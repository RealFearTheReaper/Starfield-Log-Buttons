const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const {
    DEFAULT_MAX_DISPLAYED_ENTRIES,
    extractTimestamp,
    expandPath,
    resolveDefaultLogDirectory,
    isPapyrusLogPath,
    formatHomeLogLabel,
    formatCompactCount,
    IncrementalLogReader,
    PapyrusEntryGrouper,
    FilteredLogSession,
    FilterCountTracker,
    evaluateScrollPause
} = require("./lib/logTailer");

const DEFAULT_LOG_FILE = "Papyrus.0.log";
const PAPYRUS_LANGUAGE_ID = "starfield-papyrus-log";
const POLL_INTERVAL_MS = 500;
const DECORATION_VIEWPORT_PADDING = 50;
const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 120;

let customFilterDisposables = [];
let statusBarItems = [];
let filterStatusBarEntries = [];
let homeLogStatusBarItem = null;
let livePauseStatusBarItem = null;
let activeLogPath = null;
let isAutoscrollEnabled = true;

const sessionsByKey = new Map();
const sessionsByUri = new Map();
const ignoreCloseForUris = new Set();
let editorScrollState = new WeakMap();

let sharedPollTimer = null;
let initialPollTimer = null;
const sharedReader = new IncrementalLogReader();
const sharedGrouper = new PapyrusEntryGrouper();
const sharedCountTracker = new FilterCountTracker({
    reader: sharedReader,
    grouper: sharedGrouper
});

const BUILTIN_FILTERS = [
    {
        key: "builtin:error",
        id: "error",
        label: "Error",
        criteria: "error:",
        exclude: "",
        command: "starfieldLogButtons.error",
        color: "#ff5555",
        priority: 990,
        isBuiltin: true
    },
    {
        key: "builtin:warning",
        id: "warning",
        label: "Warning",
        criteria: "warning",
        exclude: "",
        command: "starfieldLogButtons.warning",
        color: "#ffd93d",
        priority: 980,
        isBuiltin: true
    }
];

const DEFAULT_FILTER_COLORS = BUILTIN_FILTERS.map(f => f.color);
const CUSTOM_FILTER_COLOR_CHOICES = [
    { label: "Mint Green", value: "#50fa7b" },
    { label: "Cyan", value: "#8be9fd" },
    { label: "Lavender", value: "#bd93f9" },
    { label: "Pink", value: "#ff79c6" },
    { label: "Sky Blue", value: "#59c2ff" },
    { label: "Tangerine", value: "#ff9e64" },
    { label: "Teal", value: "#4ee5c2" },
    { label: "Lime", value: "#b3e635" },
    { label: "Violet", value: "#bb9af7" },
    { label: "Ice Blue", value: "#7dcfff" },
    { label: "Orchid", value: "#e1acff" },
    { label: "Coral", value: "#ff8a65" },
    { label: "Aqua", value: "#2ac3de" },
    { label: "Periwinkle", value: "#7aa2f7" }
];
const CUSTOM_FILTER_PALETTE = CUSTOM_FILTER_COLOR_CHOICES.map(c => c.value);

function assignUniqueColor(existingFilters) {
    const usedColors = new Set([
        ...DEFAULT_FILTER_COLORS.map(c => c.toLowerCase()),
        ...existingFilters.map(f => (f.color || "").toLowerCase()).filter(Boolean)
    ]);
    for (const color of CUSTOM_FILTER_PALETTE) {
        if (!usedColors.has(color.toLowerCase())) {
            return color;
        }
    }
    const index = existingFilters.length;
    const hue = (index * 137.5 + 45) % 360;
    return `hsl(${Math.round(hue)}, 80%, 65%)`;
}

function getCustomFilterColor(filter, index) {
    return (filter && filter.color) || CUSTOM_FILTER_PALETTE[index % CUSTOM_FILTER_PALETTE.length];
}

function formatColorDisplay(color) {
    const trimmed = typeof color === "string" ? color.trim() : "";
    if (!trimmed) {
        return "Auto";
    }
    const match = CUSTOM_FILTER_COLOR_CHOICES.find(
        c => c.value.toLowerCase() === trimmed.toLowerCase()
    );
    return match ? `${match.label} (${match.value})` : trimmed;
}

function formatInlineCode(text) {
    const value = String(text);
    const matches = value.match(/`+/g);
    const maxRun = matches ? Math.max(...matches.map(m => m.length)) : 0;
    const fence = "`".repeat(maxRun + 1);
    const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
    return `${fence}${pad}${value}${pad}${fence}`;
}

function sanitizeTabLabel(label) {
    const cleaned = String(label || "Filter")
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
        .replace(/\s+/g, " ")
        .trim();
    return cleaned || "Filter";
}

function filterQueryForKey(key) {
    return `filter=${encodeURIComponent(key.replace(":", "-"))}`;
}

function buildFilterUri(key, label) {
    return vscode.Uri.from({
        scheme: "starfield-log",
        path: `/Papyrus - ${sanitizeTabLabel(label)}.log`,
        query: filterQueryForKey(key)
    });
}

function getConfiguration() {
    return vscode.workspace.getConfiguration("starfieldLogButtons");
}

function getMaxDisplayedEntries() {
    const raw = getConfiguration().get("maxDisplayedEntries", DEFAULT_MAX_DISPLAYED_ENTRIES);
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) {
        return DEFAULT_MAX_DISPLAYED_ENTRIES;
    }
    return Math.floor(num);
}

function shouldShowStatusBarButtons() {
    return Boolean(getConfiguration().get("showStatusBarButtons", true));
}

function getCustomFilters() {
    return getConfiguration().get("customFilters", []);
}

function getAllFilterDefinitions() {
    const builtinDefs = BUILTIN_FILTERS.map(f => ({
        key: f.key,
        criteria: f.criteria,
        exclude: f.exclude
    }));
    const customDefs = getCustomFilters().map(f => ({
        key: `custom:${f.id}`,
        criteria: f.criteria || "",
        exclude: f.exclude || ""
    }));
    return [...builtinDefs, ...customDefs];
}

function getLogDirectory() {
    const configuredDirectory = getConfiguration().get("logDirectory", "");
    const raw = typeof configuredDirectory === "string" ? configuredDirectory.trim() : "";
    if (raw) {
        const expanded = expandPath(raw);
        if (
            !fs.existsSync(path.join(expanded, DEFAULT_LOG_FILE)) &&
            fs.existsSync(path.join(expanded, "Script", DEFAULT_LOG_FILE))
        ) {
            return path.join(expanded, "Script");
        }
        return expanded;
    }
    return resolveDefaultLogDirectory();
}

function getStandbyLines(logPath) {
    const fileName = path.basename(logPath) || DEFAULT_LOG_FILE;
    const dir = path.dirname(logPath);
    return [
        `# Waiting for ${fileName} in ${dir}...`,
        "# Tip: Ensure [Papyrus] bEnableLogging=1 and bEnableTrace=1 are set in StarfieldCustom.ini"
    ];
}

function showMissingDirectoryPrompt(logDirectory) {
    if (fs.existsSync(logDirectory)) {
        return;
    }
    void vscode.window
        .showWarningMessage(
            `Starfield Papyrus log folder not found: ${logDirectory}`,
            "Choose Papyrus Log Folder..."
        )
        .then(choice => {
            if (choice === "Choose Papyrus Log Folder...") {
                void chooseLogDirectory();
            }
        });
}

class LiveLogProvider {
    constructor() {
        this.contents = new Map();
        this.emitter = new vscode.EventEmitter();
        this.onDidChange = this.emitter.event;
    }

    provideTextDocumentContent(uri) {
        return this.contents.get(uri.toString()) || "";
    }

    update(uri, content) {
        this.contents.set(uri.toString(), content);
        this.emitter.fire(uri);
    }

    delete(uri) {
        this.contents.delete(uri.toString());
    }

    clear() {
        this.contents.clear();
    }

    dispose() {
        this.contents.clear();
        this.emitter.dispose();
    }
}

const liveLogProvider = new LiveLogProvider();

const timestampDecorationType = vscode.window.createTextEditorDecorationType({
    color: "#59c2ff",
    cursor: "pointer",
    textDecoration: "underline dotted #59c2ff66"
});

function getMergedPaddedVisibleRanges(editor, lineCount) {
    const rawRanges =
        editor.visibleRanges && editor.visibleRanges.length > 0
            ? editor.visibleRanges
            : [new vscode.Range(0, 0, Math.min(lineCount - 1, 200), 0)];

    const intervals = rawRanges
        .map(r => ({
            start: Math.max(0, r.start.line - DECORATION_VIEWPORT_PADDING),
            end: Math.min(lineCount - 1, r.end.line + DECORATION_VIEWPORT_PADDING)
        }))
        .sort((a, b) => a.start - b.start);

    const merged = [];
    for (const interval of intervals) {
        const prev = merged[merged.length - 1];
        if (!prev || interval.start > prev.end + 1) {
            merged.push({ ...interval });
        } else if (interval.end > prev.end) {
            prev.end = interval.end;
        }
    }
    return merged;
}

function applyTimestampDecorations(editor) {
    if (!editor || !editor.document || editor.document.uri.scheme !== "starfield-log") {
        return;
    }
    const doc = editor.document;
    const lineCount = doc.lineCount;
    if (lineCount <= 0) {
        editor.setDecorations(timestampDecorationType, []);
        return;
    }

    const decorations = [];
    const intervals = getMergedPaddedVisibleRanges(editor, lineCount);
    for (const interval of intervals) {
        for (let i = interval.start; i <= interval.end; i++) {
            const text = doc.lineAt(i).text;
            const ts = extractTimestamp(text);
            if (ts) {
                decorations.push(new vscode.Range(i, ts.startCol, i, ts.endCol));
            }
        }
    }
    editor.setDecorations(timestampDecorationType, decorations);
}

function updateDecorationsForUri(uri) {
    const targetUriStr = uri.toString();
    for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document.uri.toString() === targetUriStr) {
            applyTimestampDecorations(editor);
        }
    }
}

class LogDocumentLinkProvider {
    provideDocumentLinks(document) {
        if (document.uri.scheme !== "starfield-log") {
            return [];
        }
        const links = [];
        const lineCount = document.lineCount;
        const session = sessionsByUri.get(document.uri.toString());
        const activeLogName = path.basename(getActiveLogPath());

        if (session && session.model && session.model.lineMap.size > 0) {
            for (const [virtualLine, info] of session.model.lineMap.entries()) {
                if (virtualLine < 0 || virtualLine >= lineCount) {
                    continue;
                }
                const text = document.lineAt(virtualLine).text;
                const ts = extractTimestamp(text);
                if (!ts) {
                    continue;
                }
                const range = new vscode.Range(
                    new vscode.Position(virtualLine, ts.startCol),
                    new vscode.Position(virtualLine, ts.endCol)
                );
                const payload = [
                    {
                        sourceLine: info.sourceLine,
                        timestamp: info.timestamp || ts.bracketed,
                        headerPreview: info.headerPreview || text.slice(0, 160)
                    }
                ];
                const target = vscode.Uri.parse(
                    `command:starfieldLogButtons.jumpToLog?${encodeURIComponent(JSON.stringify(payload))}`
                );
                const link = new vscode.DocumentLink(range, target);
                link.tooltip = `Jump to ${ts.bracketed} (line ${info.sourceLine}) in ${activeLogName}`;
                links.push(link);
            }
            return links;
        }

        for (let i = 0; i < lineCount; i++) {
            const text = document.lineAt(i).text;
            const ts = extractTimestamp(text);
            if (!ts) {
                continue;
            }
            const range = new vscode.Range(
                new vscode.Position(i, ts.startCol),
                new vscode.Position(i, ts.endCol)
            );
            const payload = [
                {
                    timestamp: ts.bracketed,
                    headerPreview: text.slice(0, 160)
                }
            ];
            const target = vscode.Uri.parse(
                `command:starfieldLogButtons.jumpToLog?${encodeURIComponent(JSON.stringify(payload))}`
            );
            const link = new vscode.DocumentLink(range, target);
            link.tooltip = `Jump to ${ts.bracketed} in ${activeLogName}`;
            links.push(link);
        }
        return links;
    }
}

function getEditorScrollState(editor) {
    let state = editorScrollState.get(editor);
    if (!state) {
        state = { lastVisibleEndLine: null, suppressUntil: 0 };
        editorScrollState.set(editor, state);
    }
    return state;
}

function scrollEditorToBottom(editor, options = {}) {
    if (!editor || !editor.document || editor.document.uri.scheme !== "starfield-log") {
        return;
    }
    if (!options.force && editor.selection && !editor.selection.isEmpty) {
        return;
    }
    const doc = editor.document;
    const lineCount = doc.lineCount;
    if (lineCount <= 0) {
        return;
    }
    const lastLine = lineCount - 1;
    const lastCol = (doc.lineAt(lastLine).text || "").length;
    const endPosition = new vscode.Position(lastLine, lastCol);
    const range = new vscode.Range(endPosition, endPosition);

    const state = getEditorScrollState(editor);
    state.suppressUntil = Date.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;

    editor.revealRange(range, vscode.TextEditorRevealType.Default);

    if (
        vscode.window.activeTextEditor &&
        vscode.window.activeTextEditor === editor &&
        editor.selection &&
        editor.selection.isEmpty
    ) {
        editor.selection = new vscode.Selection(endPosition, endPosition);
    }
}

function revealLiveLog(uri) {
    if (!isAutoscrollEnabled) {
        return;
    }
    const targetUriStr = uri.toString();
    for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document.uri.toString() === targetUriStr && editor.document.lineCount > 0) {
            scrollEditorToBottom(editor);
        }
    }
}

function syncLiveContextKey() {
    void vscode.commands.executeCommand("setContext", "starfieldLogButtons.isLive", isAutoscrollEnabled);
}

function updateLivePauseButton() {
    if (!livePauseStatusBarItem) {
        return;
    }
    if (isAutoscrollEnabled) {
        livePauseStatusBarItem.text = "$(play) Live";
        livePauseStatusBarItem.tooltip = "Starfield logs: Autoscroll is LIVE (Click to Pause)";
        livePauseStatusBarItem.color = "#50fa7b";
    } else {
        livePauseStatusBarItem.text = "$(debug-pause) Paused";
        livePauseStatusBarItem.tooltip =
            "Starfield logs: Autoscroll is PAUSED (Click to Resume & Snap to Bottom)";
        livePauseStatusBarItem.color = "#ffd93d";
    }
}

function scrollToBottomAllVisibleViews() {
    for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document.uri.scheme === "starfield-log") {
            scrollEditorToBottom(editor, { force: true });
        }
    }
}

function setAutoscrollEnabled(enabled) {
    isAutoscrollEnabled = Boolean(enabled);
    syncLiveContextKey();
    updateLivePauseButton();
    if (isAutoscrollEnabled) {
        scrollToBottomAllVisibleViews();
    }
}

function toggleAutoscroll() {
    setAutoscrollEnabled(!isAutoscrollEnabled);
}

function normalizeFsPathForCompare(fsPath) {
    if (typeof fsPath !== "string" || !fsPath) {
        return "";
    }
    const normalized = path.normalize(fsPath);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function extractTabFileFsPath(tab) {
    if (
        tab &&
        tab.input &&
        !tab.input.modified &&
        tab.input.uri &&
        tab.input.uri.scheme === "file" &&
        typeof tab.input.uri.fsPath === "string"
    ) {
        return tab.input.uri.fsPath;
    }
    return "";
}

function findOpenPapyrusLogTabPath() {
    const tabGroupsApi = vscode.window.tabGroups;
    if (!tabGroupsApi || !Array.isArray(tabGroupsApi.all)) {
        return "";
    }
    const candidates = [];
    const seen = new Set();
    const pushTab = tab => {
        const fsPath = extractTabFileFsPath(tab);
        if (!fsPath) {
            return;
        }
        const key = normalizeFsPathForCompare(fsPath);
        if (!key || seen.has(key)) {
            return;
        }
        seen.add(key);
        candidates.push(fsPath);
    };

    if (tabGroupsApi.activeTabGroup) {
        pushTab(tabGroupsApi.activeTabGroup.activeTab);
        for (const tab of tabGroupsApi.activeTabGroup.tabs || []) {
            pushTab(tab);
        }
    }
    for (const group of tabGroupsApi.all) {
        pushTab(group.activeTab);
    }
    for (const group of tabGroupsApi.all) {
        for (const tab of group.tabs || []) {
            pushTab(tab);
        }
    }

    for (const fsPath of candidates) {
        if (isPapyrusLogPath(fsPath) && fs.existsSync(fsPath)) {
            return fsPath;
        }
    }
    return "";
}

function getActiveLogPath() {
    if (activeLogPath && fs.existsSync(activeLogPath)) {
        return activeLogPath;
    }
    activeLogPath = null;

    const activeEditor = vscode.window.activeTextEditor;
    if (
        activeEditor &&
        activeEditor.document &&
        activeEditor.document.uri &&
        activeEditor.document.uri.scheme === "file"
    ) {
        const fsPath = activeEditor.document.uri.fsPath;
        if (isPapyrusLogPath(fsPath) && fs.existsSync(fsPath)) {
            activeLogPath = fsPath;
            return activeLogPath;
        }
    }

    const openTabPath = findOpenPapyrusLogTabPath();
    if (openTabPath) {
        activeLogPath = openTabPath;
        return activeLogPath;
    }

    return path.join(getLogDirectory(), DEFAULT_LOG_FILE);
}

function updateHomeLogButton() {
    if (!homeLogStatusBarItem) {
        return;
    }
    const activePath = getActiveLogPath();
    homeLogStatusBarItem.text = formatHomeLogLabel(activePath);
    homeLogStatusBarItem.tooltip = `Starfield: Jump to ${path.basename(activePath)} (${activePath})`;
}

function setActiveLogPath(fsPath) {
    if (typeof fsPath !== "string" || !fsPath) {
        return;
    }
    const prevResolved = activeLogPath || sharedCountTracker.logPath || "";
    const changed = normalizeFsPathForCompare(fsPath) !== normalizeFsPathForCompare(prevResolved);
    activeLogPath = fsPath;
    if (changed) {
        pollSharedLog();
        updateHomeLogButton();
        refreshAllUiIndicators();
    } else {
        updateHomeLogButton();
    }
}

function findOpenFileTabViewColumn(targetFsPath) {
    const tabGroupsApi = vscode.window.tabGroups;
    if (!tabGroupsApi || !Array.isArray(tabGroupsApi.all)) {
        return undefined;
    }
    const expected = normalizeFsPathForCompare(targetFsPath);
    if (!expected) {
        return undefined;
    }
    for (const group of tabGroupsApi.all) {
        for (const tab of group.tabs || []) {
            const fsPath = extractTabFileFsPath(tab);
            if (fsPath && normalizeFsPathForCompare(fsPath) === expected) {
                return group.viewColumn;
            }
        }
    }
    return undefined;
}

async function openFullLogWithFallback(logPath, targetZeroBasedLine = null) {
    const fileUri = vscode.Uri.file(logPath);
    const existingViewColumn = findOpenFileTabViewColumn(fileUri.fsPath || logPath);
    const showOptions =
        existingViewColumn !== undefined
            ? { preview: false, viewColumn: existingViewColumn }
            : { preview: false };
    try {
        const doc = await vscode.workspace.openTextDocument(fileUri);
        const editor = await vscode.window.showTextDocument(doc, showOptions);
        return { doc, editor, usedLargeFileFallback: false };
    } catch (_) {
        const options = { ...showOptions };
        if (typeof targetZeroBasedLine === "number" && targetZeroBasedLine >= 0) {
            const pos = new vscode.Position(targetZeroBasedLine, 0);
            options.selection = new vscode.Range(pos, pos);
        }
        await vscode.commands.executeCommand("vscode.open", fileUri, options);
        return {
            doc: null,
            editor: vscode.window.activeTextEditor || null,
            usedLargeFileFallback: true
        };
    }
}

function lineMatchesJumpTarget(lineText, timestamp, headerPreview) {
    if (headerPreview && lineText.startsWith(headerPreview)) {
        return true;
    }
    if (timestamp && lineText.includes(timestamp)) {
        if (!headerPreview || lineText.trim().startsWith(timestamp)) {
            return true;
        }
    }
    return false;
}

async function openFullLog() {
    const logPath = getActiveLogPath();
    const logName = path.basename(logPath);
    const logDirectory = path.dirname(logPath);
    if (!fs.existsSync(logPath)) {
        void vscode.window
            .showWarningMessage(
                `${logName} not found in ${logDirectory}`,
                "Choose Papyrus Log Folder..."
            )
            .then(choice => {
                if (choice === "Choose Papyrus Log Folder...") {
                    void chooseLogDirectory();
                }
            });
        return;
    }
    await openFullLogWithFallback(logPath);
}

async function jumpToLog(arg) {
    let target = arg;
    if (typeof target === "string") {
        try {
            target = JSON.parse(decodeURIComponent(target));
        } catch (_) {
            try {
                target = JSON.parse(target);
            } catch (__) {}
        }
    }
    if (Array.isArray(target)) {
        target = target[0];
    }

    const logPath = getActiveLogPath();
    const logName = path.basename(logPath);
    const logDirectory = path.dirname(logPath);
    if (!fs.existsSync(logPath)) {
        void vscode.window
            .showErrorMessage(`${logName} not found in ${logDirectory}`, "Choose Papyrus Log Folder...")
            .then(choice => {
                if (choice === "Choose Papyrus Log Folder...") {
                    void chooseLogDirectory();
                }
            });
        return;
    }

    const expectedZeroBased =
        target && Number.isInteger(target.sourceLine) && target.sourceLine >= 1
            ? target.sourceLine - 1
            : null;

    setAutoscrollEnabled(false);

    const { doc, editor, usedLargeFileFallback } = await openFullLogWithFallback(
        logPath,
        expectedZeroBased
    );

    if (usedLargeFileFallback || !doc || !editor || !target) {
        return;
    }

    const timestamp = target.timestamp || "";
    const headerPreview = target.headerPreview || target.lineText || "";
    const lineCount = doc.lineCount;
    let foundLineIndex = -1;

    if (expectedZeroBased !== null && expectedZeroBased < lineCount) {
        if (lineMatchesJumpTarget(doc.lineAt(expectedZeroBased).text, timestamp, headerPreview)) {
            foundLineIndex = expectedZeroBased;
        } else {
            for (let delta = 1; delta <= 25; delta++) {
                const up = expectedZeroBased - delta;
                if (up >= 0 && lineMatchesJumpTarget(doc.lineAt(up).text, timestamp, headerPreview)) {
                    foundLineIndex = up;
                    break;
                }
                const down = expectedZeroBased + delta;
                if (
                    down < lineCount &&
                    lineMatchesJumpTarget(doc.lineAt(down).text, timestamp, headerPreview)
                ) {
                    foundLineIndex = down;
                    break;
                }
            }
        }
    }

    if (foundLineIndex === -1 && headerPreview) {
        for (let i = 0; i < lineCount; i++) {
            if (doc.lineAt(i).text.startsWith(headerPreview)) {
                foundLineIndex = i;
                break;
            }
        }
        if (foundLineIndex === -1) {
            const trimmed = headerPreview.trim();
            for (let i = 0; i < lineCount; i++) {
                if (doc.lineAt(i).text.trim().startsWith(trimmed)) {
                    foundLineIndex = i;
                    break;
                }
            }
        }
    }

    if (foundLineIndex === -1 && timestamp) {
        for (let i = 0; i < lineCount; i++) {
            if (doc.lineAt(i).text.includes(timestamp)) {
                foundLineIndex = i;
                break;
            }
        }
    }

    if (foundLineIndex === -1 && expectedZeroBased !== null && expectedZeroBased < lineCount) {
        foundLineIndex = expectedZeroBased;
    }

    if (foundLineIndex !== -1) {
        const pos = new vscode.Position(foundLineIndex, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } else {
        void vscode.window.showInformationMessage(
            `Could not find timestamp ${timestamp} in ${logName}.`
        );
    }
}

function buildFilterTooltip(info, resolvedLogPath) {
    const session = sessionsByKey.get(info.key);
    const bgCount = sharedCountTracker.getCount(info.key);
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = false;
    md.appendMarkdown(`**${info.label}**\n\n`);
    md.appendMarkdown(`- **Criteria:** ${formatInlineCode(info.criteria || "(all)")}\n`);
    if (info.exclude) {
        md.appendMarkdown(`- **Exclude:** ${formatInlineCode(info.exclude)}\n`);
    }
    if (info.color !== undefined) {
        md.appendMarkdown(`- **Color:** ${formatColorDisplay(info.color)}\n`);
    }
    if (!info.isBuiltin) {
        const pinText = info.pinned !== false ? "Pinned" : "Hidden (Sidebar only)";
        md.appendMarkdown(`- **Status Bar:** ${pinText}\n`);
    }
    md.appendMarkdown(`- **Log:** ${formatInlineCode(resolvedLogPath)}\n`);
    if (sharedCountTracker.logExists) {
        md.appendMarkdown(`- **Matches:** ${bgCount.toLocaleString("en-US")} matched\n`);
    } else {
        md.appendMarkdown("- **Matches:** Standby (waiting for log)\n");
    }
    if (session) {
        if (session.isStandby) {
            md.appendMarkdown("- **Tab Status:** Open (standby)");
        } else if (session.model.totalMatchedCount === 0 && bgCount > 0) {
            md.appendMarkdown("- **Tab Status:** Open (cleared — use Reload to restore)");
        } else {
            md.appendMarkdown(
                `- **Tab Status:** Open (${session.model.totalMatchedCount.toLocaleString("en-US")} shown)`
            );
        }
    } else {
        md.appendMarkdown("- **Tab Status:** Closed (click to open)");
    }
    return md;
}

class FiltersTreeDataProvider {
    constructor() {
        this._onDidChangeTreeData = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    }

    refresh() {
        this._onDidChangeTreeData.fire(undefined);
    }

    getTreeItem(element) {
        if (!element) {
            return null;
        }
        if (element.kind === "section") {
            const item = new vscode.TreeItem(
                element.label,
                vscode.TreeItemCollapsibleState.Expanded
            );
            item.id = `section:${element.id}`;
            item.contextValue = "filterSection";
            return item;
        }
        if (element.kind === "emptyCustom") {
            const item = new vscode.TreeItem(
                "No custom filters yet",
                vscode.TreeItemCollapsibleState.None
            );
            item.id = "emptyCustom";
            item.description = "Click to add";
            item.tooltip = "Add a custom Starfield Papyrus log filter";
            item.iconPath = new vscode.ThemeIcon("add");
            item.contextValue = "emptyCustomPlaceholder";
            item.command = {
                command: "starfieldLogButtons.addFilter",
                title: "Add Custom Log Filter"
            };
            return item;
        }

        const resolvedLogPath = getActiveLogPath();
        if (element.kind === "builtin") {
            const btn = element.filter;
            const countText = sharedCountTracker.logExists
                ? sharedCountTracker.getCount(btn.key).toLocaleString("en-US")
                : "Standby";
            const item = new vscode.TreeItem(btn.label, vscode.TreeItemCollapsibleState.None);
            item.id = btn.key;
            item.description = countText;
            item.iconPath = new vscode.ThemeIcon(
                btn.id === "error" ? "error" : "warning",
                new vscode.ThemeColor(btn.id === "error" ? "charts.red" : "charts.yellow")
            );
            item.contextValue = "builtinFilter";
            item.tooltip = buildFilterTooltip(
                {
                    key: btn.key,
                    label: btn.label,
                    criteria: btn.criteria,
                    exclude: btn.exclude,
                    color: btn.color,
                    isBuiltin: true
                },
                resolvedLogPath
            );
            item.command = {
                command: btn.command,
                title: `Open ${btn.label} Filtered Log`
            };
            return item;
        }

        const filter = element.filter;
        const key = `custom:${filter.id}`;
        const label = filter.name || "Filter";
        const isPinned = filter.pinned !== false;
        const countText = sharedCountTracker.logExists
            ? sharedCountTracker.getCount(key).toLocaleString("en-US")
            : "Standby";
        const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        item.id = key;
        item.description = isPinned ? countText : `${countText} · unpinned`;
        item.iconPath = new vscode.ThemeIcon(isPinned ? "filter" : "eye-closed");
        item.contextValue = isPinned ? "customFilterPinned" : "customFilterUnpinned";
        item.tooltip = buildFilterTooltip(
            {
                key,
                label,
                criteria: filter.criteria || "",
                exclude: filter.exclude || "",
                color: getCustomFilterColor(filter, element.index),
                pinned: isPinned,
                isBuiltin: false
            },
            resolvedLogPath
        );
        item.command = {
            command: commandIdForFilter(filter.id),
            title: `Open ${label} Filtered Log`
        };
        return item;
    }

    getChildren(element) {
        if (!element) {
            return [
                { kind: "section", id: "builtin", label: "Built-in Filters" },
                { kind: "section", id: "custom", label: "Custom Filters" }
            ];
        }
        if (element.kind === "section" && element.id === "builtin") {
            return BUILTIN_FILTERS.map(filter => ({ kind: "builtin", filter }));
        }
        if (element.kind === "section" && element.id === "custom") {
            const filters = getCustomFilters();
            if (filters.length === 0) {
                return [{ kind: "emptyCustom" }];
            }
            return filters.map((filter, index) => ({ kind: "custom", filter, index }));
        }
        return [];
    }

    dispose() {
        this._onDidChangeTreeData.dispose();
    }
}

const filtersTreeProvider = new FiltersTreeDataProvider();

function refreshAllUiIndicators() {
    updateHomeLogButton();
    updateFilterStatusBarItems();
    filtersTreeProvider.refresh();
}

function flushDirtySessions() {
    let anyUpdated = false;
    for (const session of sessionsByKey.values()) {
        if (!session.model.dirty) {
            continue;
        }
        anyUpdated = true;
        const text = session.model.render();
        liveLogProvider.update(session.uri, text);
        updateDecorationsForUri(session.uri);
        if (isAutoscrollEnabled && session.model.getActiveEntryCount() > 0) {
            setTimeout(() => revealLiveLog(session.uri), 0);
        }
    }
    if (anyUpdated) {
        refreshAllUiIndicators();
    }
    return anyUpdated;
}

function pollSharedLog() {
    const logPath = getActiveLogPath();
    const activeModels = Array.from(sessionsByKey.values(), s => s.model);

    let result;
    try {
        result = sharedCountTracker.poll(logPath, activeModels, {
            onPathChange: () => {
                for (const session of sessionsByKey.values()) {
                    session.model.reset();
                    session.isStandby = false;
                }
            },
            onReset: () => {
                for (const session of sessionsByKey.values()) {
                    session.model.reset();
                }
            }
        });
    } catch (_) {
        return;
    }

    if (!result.exists) {
        for (const session of sessionsByKey.values()) {
            if (!session.isStandby || result.isReset || result.pathChanged) {
                session.isStandby = true;
                session.model.setStandby(getStandbyLines(logPath));
            }
        }
        const anyUpdated = flushDirtySessions();
        if (result.countsChanged && !anyUpdated) {
            refreshAllUiIndicators();
        }
        return;
    }

    for (const session of sessionsByKey.values()) {
        if (session.isStandby) {
            session.isStandby = false;
            session.model.clearStandby();
        }
    }

    const anyUpdated = flushDirtySessions();
    if (result.countsChanged && !anyUpdated) {
        refreshAllUiIndicators();
    }
}

function startSharedPoller() {
    if (!sharedPollTimer) {
        sharedPollTimer = setInterval(pollSharedLog, POLL_INTERVAL_MS);
    }
}

function stopSharedPoller() {
    if (initialPollTimer) {
        clearTimeout(initialPollTimer);
        initialPollTimer = null;
    }
    if (sharedPollTimer) {
        clearInterval(sharedPollTimer);
        sharedPollTimer = null;
    }
    sharedCountTracker.reset();
}

async function showSessionDocument(session) {
    let document = await vscode.workspace.openTextDocument(session.uri);
    if (document.languageId !== PAPYRUS_LANGUAGE_ID) {
        const uriStr = session.uri.toString();
        ignoreCloseForUris.add(uriStr);
        try {
            document = await vscode.languages.setTextDocumentLanguage(document, PAPYRUS_LANGUAGE_ID);
        } catch (_) {
        } finally {
            setTimeout(() => ignoreCloseForUris.delete(uriStr), 250);
        }
    }
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    if (editor) {
        applyTimestampDecorations(editor);
        const state = getEditorScrollState(editor);
        if (editor.visibleRanges && editor.visibleRanges.length > 0) {
            state.lastVisibleEndLine = Math.max(...editor.visibleRanges.map(r => r.end.line));
        }
        if (isAutoscrollEnabled) {
            scrollEditorToBottom(editor, { force: true });
            setTimeout(() => scrollEditorToBottom(editor), 100);
        }
    }
}

async function openFilterSession({ key, label, criteria, exclude = "" }) {
    const existing = sessionsByKey.get(key);
    if (existing) {
        await showSessionDocument(existing);
        return;
    }

    const logPath = getActiveLogPath();
    const logDirectory = path.dirname(logPath);
    const uri = buildFilterUri(key, label);
    const model = new FilteredLogSession({
        key,
        label,
        criteria,
        exclude,
        maxDisplayedEntries: getMaxDisplayedEntries()
    });
    const session = {
        key,
        label,
        criteria,
        exclude,
        uri,
        model,
        isStandby: false
    };

    if (sharedCountTracker.logPath === logPath && sharedCountTracker.logExists) {
        pollSharedLog();
        const initialReader = new IncrementalLogReader();
        const initialGrouper = new PapyrusEntryGrouper();
        let initialResult;
        try {
            initialResult = initialReader.pollStream(logPath, {
                maxOffset: sharedReader.offset,
                onLine: record => initialGrouper.ingestLine(record, [model])
            });
        } catch (_) {
            initialResult = { exists: false, isReset: false, lineCount: 0 };
        }
        if (initialResult.exists) {
            initialGrouper.flushPending([model]);
            sharedGrouper.adoptSessionState(model, initialGrouper);
        } else {
            session.isStandby = true;
            model.setStandby(getStandbyLines(logPath));
            showMissingDirectoryPrompt(logDirectory);
        }
        sessionsByKey.set(key, session);
        sessionsByUri.set(uri.toString(), session);
    } else {
        sessionsByKey.set(key, session);
        sessionsByUri.set(uri.toString(), session);
        pollSharedLog();
        if (!sharedCountTracker.logExists) {
            session.isStandby = true;
            model.setStandby(getStandbyLines(logPath));
            showMissingDirectoryPrompt(logDirectory);
        }
    }

    liveLogProvider.update(uri, model.render());
    refreshAllUiIndicators();
    startSharedPoller();

    await showSessionDocument(session);
}

function reloadAllViews() {
    sharedCountTracker.reset();
    sharedCountTracker.setFilters(getAllFilterDefinitions());

    const maxEntries = getMaxDisplayedEntries();
    for (const session of sessionsByKey.values()) {
        session.isStandby = false;
        session.model.maxDisplayedEntries = maxEntries;
        session.model.reset();
    }

    pollSharedLog();
    refreshAllUiIndicators();
}

function isStarfieldLogTab(tab) {
    return Boolean(tab && tab.input && tab.input.uri && tab.input.uri.scheme === "starfield-log");
}

async function closeTabsMatching(predicate) {
    const tabGroupsApi = vscode.window.tabGroups;
    if (
        !tabGroupsApi ||
        !Array.isArray(tabGroupsApi.all) ||
        typeof tabGroupsApi.close !== "function"
    ) {
        return;
    }
    const matchingTabs = [];
    for (const group of tabGroupsApi.all) {
        for (const tab of group.tabs || []) {
            if (predicate(tab)) {
                matchingTabs.push(tab);
            }
        }
    }
    if (matchingTabs.length > 0) {
        try {
            await tabGroupsApi.close(matchingTabs, true);
        } catch (_) {}
    }
}

async function disposeSessionAndCloseTabs(key) {
    const session = sessionsByKey.get(key);
    const expectedQuery = filterQueryForKey(key);
    const targetUriStr = session ? session.uri.toString() : "";
    if (session) {
        sessionsByKey.delete(key);
        sessionsByUri.delete(targetUriStr);
        liveLogProvider.delete(session.uri);
    }
    await closeTabsMatching(
        tab =>
            isStarfieldLogTab(tab) &&
            (tab.input.uri.toString() === targetUriStr || tab.input.uri.query === expectedQuery)
    );
}

async function closeAllFilteredTabs() {
    sessionsByKey.clear();
    sessionsByUri.clear();
    liveLogProvider.clear();
    await closeTabsMatching(isStarfieldLogTab);
    refreshAllUiIndicators();
}

async function syncCustomSessionsWithConfig() {
    const customFilters = getCustomFilters();
    const filtersByKey = new Map(customFilters.map(f => [`custom:${f.id}`, f]));
    const validCustomQueries = new Set(
        customFilters.map(f => filterQueryForKey(`custom:${f.id}`))
    );

    const removedKeys = [];
    let needsReload = false;

    for (const session of sessionsByKey.values()) {
        if (!session.key.startsWith("custom:")) {
            continue;
        }
        const updated = filtersByKey.get(session.key);
        if (!updated) {
            removedKeys.push(session.key);
            continue;
        }
        const nextCriteria = updated.criteria || "";
        const nextExclude = updated.exclude || "";
        const nextLabel = updated.name || "Filter";
        if (session.criteria !== nextCriteria || session.exclude !== nextExclude) {
            session.criteria = nextCriteria;
            session.exclude = nextExclude;
            session.label = nextLabel;
            session.model = new FilteredLogSession({
                key: session.key,
                label: nextLabel,
                criteria: nextCriteria,
                exclude: nextExclude,
                maxDisplayedEntries: getMaxDisplayedEntries()
            });
            needsReload = true;
        } else if (session.label !== nextLabel) {
            session.label = nextLabel;
            session.model.label = nextLabel;
        }
    }

    for (const removedKey of removedKeys) {
        await disposeSessionAndCloseTabs(removedKey);
    }

    await closeTabsMatching(tab => {
        if (!isStarfieldLogTab(tab)) {
            return false;
        }
        const query = tab.input.uri.query || "";
        return query.startsWith("filter=custom-") && !validCustomQueries.has(query);
    });

    sharedCountTracker.setFilters(getAllFilterDefinitions());

    if (needsReload) {
        reloadAllViews();
    } else {
        refreshAllUiIndicators();
    }
}

function clearSession(session) {
    if (!session) {
        return;
    }
    const logPath = getActiveLogPath();
    session.model.reset();
    if (!fs.existsSync(logPath)) {
        session.isStandby = true;
        session.model.setStandby(getStandbyLines(logPath));
    } else {
        session.isStandby = false;
    }
    liveLogProvider.update(session.uri, session.model.render());
    updateDecorationsForUri(session.uri);
    refreshAllUiIndicators();
}

function clearActiveView(uriArg) {
    let targetUri = null;
    if (uriArg && typeof uriArg.toString === "function" && uriArg.scheme === "starfield-log") {
        targetUri = uriArg;
    } else if (
        vscode.window.activeTextEditor &&
        vscode.window.activeTextEditor.document.uri.scheme === "starfield-log"
    ) {
        targetUri = vscode.window.activeTextEditor.document.uri;
    }
    if (!targetUri) {
        return;
    }
    const session = sessionsByUri.get(targetUri.toString());
    if (session) {
        clearSession(session);
    }
}

function clearAllViews() {
    for (const session of sessionsByKey.values()) {
        clearSession(session);
    }
}

function commandIdForFilter(id) {
    return `starfieldLogButtons.customFilter.${id}`;
}

function disposeDynamicResources() {
    statusBarItems.forEach(item => item.dispose());
    statusBarItems = [];
    filterStatusBarEntries = [];
    homeLogStatusBarItem = null;
    livePauseStatusBarItem = null;
    customFilterDisposables.forEach(d => d.dispose());
    customFilterDisposables = [];
}

function registerCustomFilters() {
    customFilterDisposables.forEach(disposable => disposable.dispose());
    customFilterDisposables = [];
    for (const filter of getCustomFilters()) {
        const key = `custom:${filter.id}`;
        customFilterDisposables.push(
            vscode.commands.registerCommand(commandIdForFilter(filter.id), () =>
                openFilterSession({
                    key,
                    label: filter.name || "Filter",
                    criteria: filter.criteria || "",
                    exclude: filter.exclude || ""
                })
            )
        );
    }
}

function updateFilterStatusBarItems() {
    const resolvedLogPath = getActiveLogPath();
    for (const entry of filterStatusBarEntries) {
        if (sharedCountTracker.logExists) {
            const count = sharedCountTracker.getCount(entry.key);
            entry.item.text = `${entry.label} (${formatCompactCount(count)})`;
        } else {
            entry.item.text = entry.label;
        }
        entry.item.tooltip = buildFilterTooltip(entry, resolvedLogPath);
    }
}

function refreshStatusBarItems() {
    statusBarItems.forEach(item => item.dispose());
    statusBarItems = [];
    filterStatusBarEntries = [];
    homeLogStatusBarItem = null;
    livePauseStatusBarItem = null;

    if (!shouldShowStatusBarButtons()) {
        return;
    }

    homeLogStatusBarItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Left,
        1005
    );
    homeLogStatusBarItem.command = "starfieldLogButtons.openFullLog";
    updateHomeLogButton();
    homeLogStatusBarItem.show();
    statusBarItems.push(homeLogStatusBarItem);

    const manageFiltersItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Left,
        1000
    );
    manageFiltersItem.text = "$(filter) Manage Filters";
    manageFiltersItem.tooltip = "Starfield: Manage custom log filters";
    manageFiltersItem.command = "starfieldLogButtons.manageFilters";
    manageFiltersItem.show();
    statusBarItems.push(manageFiltersItem);

    livePauseStatusBarItem = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Left,
        995
    );
    livePauseStatusBarItem.command = "starfieldLogButtons.toggleLivePause";
    updateLivePauseButton();
    livePauseStatusBarItem.show();
    statusBarItems.push(livePauseStatusBarItem);

    BUILTIN_FILTERS.forEach(btn => {
        const item = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            btn.priority
        );
        item.command = btn.command;
        item.color = btn.color;
        item.show();
        statusBarItems.push(item);
        filterStatusBarEntries.push({
            key: btn.key,
            label: btn.label,
            criteria: btn.criteria,
            exclude: btn.exclude,
            color: btn.color,
            isBuiltin: true,
            item
        });
    });

    const customFilters = getCustomFilters();
    customFilters.forEach((filter, index) => {
        if (filter.pinned === false) {
            return;
        }
        const color = getCustomFilterColor(filter, index);
        const label = filter.name || "Filter";
        const item = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            970 - index * 10
        );
        item.command = commandIdForFilter(filter.id);
        item.color = color;
        item.show();
        statusBarItems.push(item);
        filterStatusBarEntries.push({
            key: `custom:${filter.id}`,
            label,
            criteria: filter.criteria || "",
            exclude: filter.exclude || "",
            color,
            pinned: true,
            isBuiltin: false,
            item
        });
    });

    updateFilterStatusBarItems();
}

async function saveCustomFilters(filters) {
    await getConfiguration().update(
        "customFilters",
        filters,
        vscode.ConfigurationTarget.Global
    );
}

async function toggleStatusBarButtons() {
    const current = shouldShowStatusBarButtons();
    const next = !current;
    await getConfiguration().update(
        "showStatusBarButtons",
        next,
        vscode.ConfigurationTarget.Global
    );
    if (!next) {
        void vscode.window
            .showInformationMessage(
                "Starfield status bar buttons hidden. Use the Starfield Logs sidebar or 'Starfield: Toggle Log Buttons in Status Bar' to restore them.",
                "Restore Buttons"
            )
            .then(choice => {
                if (choice === "Restore Buttons") {
                    void getConfiguration().update(
                        "showStatusBarButtons",
                        true,
                        vscode.ConfigurationTarget.Global
                    );
                }
            });
    }
}

function extractFilterId(arg) {
    if (!arg) {
        return "";
    }
    if (typeof arg === "string") {
        return arg;
    }
    if (arg.filter && arg.filter.id) {
        return arg.filter.id;
    }
    if (arg.id) {
        return String(arg.id).replace(/^custom:/, "");
    }
    return "";
}

async function createAndOpenCustomFilter({ name, criteria, exclude = "" }) {
    const filters = getCustomFilters();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const color = assignUniqueColor(filters);
    const filter = {
        id,
        name: name.trim(),
        criteria,
        ...(exclude ? { exclude } : {}),
        color,
        pinned: true
    };
    await saveCustomFilters([...filters, filter]);
    await openFilterSession({
        key: `custom:${filter.id}`,
        label: filter.name,
        criteria: filter.criteria,
        exclude: filter.exclude || ""
    });
    return filter;
}

async function addCustomFilterFlow() {
    const name = await vscode.window.showInputBox({
        title: "Add Custom Starfield Log Filter",
        prompt: "Button / filter name",
        placeHolder: "For example: DarkStar or Ship repairs",
        validateInput: value => (value.trim() ? undefined : "Enter a filter name.")
    });
    if (!name) {
        return;
    }
    const trimmedName = name.trim();
    const criteria = await vscode.window.showInputBox({
        title: `Add Filter: ${trimmedName}`,
        prompt: "Criteria: Plain text (separate multiple terms with , or |) or /regex/i",
        value: trimmedName,
        valueSelection: [0, trimmedName.length],
        placeHolder: "For example: [DS.TGO] or DSQT, DSQ or /error|exception/i",
        validateInput: value => (value ? undefined : "Enter search criteria.")
    });
    if (!criteria) {
        return;
    }
    const exclude = await vscode.window.showInputBox({
        title: `Add Filter: ${trimmedName}`,
        prompt: "Optional exclude pattern: Plain text (separate multiple terms with , or |) or /regex/i",
        placeHolder: "Leave blank for none, or enter noise to skip"
    });
    if (exclude === undefined) {
        return;
    }
    const filter = await createAndOpenCustomFilter({
        name: trimmedName,
        criteria,
        exclude
    });
    void vscode.window.showInformationMessage(`Added filter "${filter.name}".`);
}

async function filterBySelection() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage(
            "Select text in a Papyrus log first to create a filter."
        );
        return;
    }
    const rawSelection = editor.document.getText(editor.selection);
    const firstLine =
        rawSelection
            .split(/\r?\n/)
            .map(line => line.trim())
            .find(Boolean) || "";
    if (!firstLine) {
        void vscode.window.showInformationMessage("Selected text is empty.");
        return;
    }

    const name = await vscode.window.showInputBox({
        title: "Starfield: Filter Log by Selection",
        prompt: `Filter name (criteria set to "${firstLine}"; press Enter to create and open)`,
        value: firstLine,
        valueSelection: [0, firstLine.length],
        validateInput: value => (value.trim() ? undefined : "Enter a filter name.")
    });
    if (!name) {
        return;
    }
    await createAndOpenCustomFilter({
        name: name.trim(),
        criteria: firstLine
    });
}

async function deleteCustomFilterById(filterId) {
    if (!filterId) {
        return false;
    }
    const filters = getCustomFilters();
    const target = filters.find(f => f.id === filterId);
    if (!target) {
        return false;
    }
    await disposeSessionAndCloseTabs(`custom:${filterId}`);
    await saveCustomFilters(filters.filter(f => f.id !== filterId));
    return true;
}

async function togglePinCustomFilter(filterId, explicitState) {
    if (!filterId) {
        return false;
    }
    const filters = getCustomFilters();
    let changed = false;
    const updated = filters.map(f => {
        if (f.id !== filterId) {
            return f;
        }
        const currentPinned = f.pinned !== false;
        const nextPinned = explicitState !== undefined ? Boolean(explicitState) : !currentPinned;
        if (nextPinned !== currentPinned) {
            changed = true;
        }
        return { ...f, pinned: nextPinned };
    });
    if (changed) {
        await saveCustomFilters(updated);
    }
    return changed;
}

async function moveCustomFilter(filterId, delta) {
    if (!filterId) {
        return;
    }
    const filters = [...getCustomFilters()];
    const index = filters.findIndex(f => f.id === filterId);
    if (index === -1) {
        return;
    }
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= filters.length) {
        return;
    }
    const [item] = filters.splice(index, 1);
    filters.splice(targetIndex, 0, item);
    await saveCustomFilters(filters);
}

async function pickFilterColor(currentColor, otherFilters) {
    const items = [
        {
            label: "$(sparkle) Auto",
            description: "Assign next unused palette color",
            mode: "auto"
        },
        {
            label: "$(edit) Custom hex/CSS color...",
            description: currentColor ? `Current: ${currentColor}` : "Enter a hex or CSS color",
            mode: "custom"
        },
        {
            label: "Palette Swatches",
            kind: vscode.QuickPickItemKind.Separator
        },
        ...CUSTOM_FILTER_COLOR_CHOICES.map(swatch => ({
            label: swatch.label,
            description: swatch.value,
            picked: Boolean(
                currentColor && currentColor.toLowerCase() === swatch.value.toLowerCase()
            ),
            mode: "preset",
            value: swatch.value
        }))
    ];

    const picked = await vscode.window.showQuickPick(items, {
        title: "Choose Filter Status Bar Color",
        placeHolder: `Current: ${formatColorDisplay(currentColor)}`
    });
    if (!picked) {
        return undefined;
    }
    if (picked.mode === "auto") {
        return assignUniqueColor(otherFilters);
    }
    if (picked.mode === "preset") {
        return picked.value;
    }
    const custom = await vscode.window.showInputBox({
        title: "Custom Status Bar Color",
        prompt: "Enter a hex color (e.g. #50fa7b) or CSS color, or leave blank for Auto",
        value: currentColor || ""
    });
    if (custom === undefined) {
        return undefined;
    }
    return custom.trim() || assignUniqueColor(otherFilters);
}

async function editCustomFilterFlow(filterId) {
    if (!filterId) {
        return;
    }
    while (true) {
        const filters = getCustomFilters();
        const target = filters.find(f => f.id === filterId);
        if (!target) {
            return;
        }
        const isPinned = target.pinned !== false;
        const fieldItems = [
            {
                field: "name",
                label: `$(tag) Name: ${target.name || "Filter"}`,
                description: "Rename this filter"
            },
            {
                field: "criteria",
                label: `$(search) Criteria: ${target.criteria || ""}`,
                description: "Plain text (separate multiple terms with , or |) or /regex/i"
            },
            {
                field: "exclude",
                label: `$(exclude) Exclude: ${target.exclude || "(none)"}`,
                description: "Optional exclude pattern (, or | or /regex/i)"
            },
            {
                field: "color",
                label: `$(symbol-color) Color: ${formatColorDisplay(target.color)}`,
                description: "Pick a named palette swatch or custom color"
            },
            {
                field: "pinned",
                label: `$(${isPinned ? "pinned" : "pin"}) Status Bar: ${isPinned ? "Pinned" : "Hidden (Sidebar only)"}`,
                description: "Toggle status bar button visibility"
            },
            {
                field: "done",
                label: "$(check) Done",
                description: "Close filter editor"
            }
        ];

        const picked = await vscode.window.showQuickPick(fieldItems, {
            title: `Edit Filter: ${target.name || "Filter"}`,
            placeHolder: "Pick a field to edit (each change saves immediately)"
        });
        if (!picked || picked.field === "done") {
            return;
        }

        let nextFilter = { ...target };
        if (picked.field === "name") {
            const name = await vscode.window.showInputBox({
                title: `Edit Filter: ${target.name || "Filter"}`,
                prompt: "Filter name",
                value: target.name || "",
                validateInput: value => (value.trim() ? undefined : "Enter a filter name.")
            });
            if (!name) {
                continue;
            }
            nextFilter.name = name.trim();
        } else if (picked.field === "criteria") {
            const criteria = await vscode.window.showInputBox({
                title: `Edit Filter: ${target.name || "Filter"}`,
                prompt: "Criteria: Plain text (separate multiple terms with , or |) or /regex/i",
                value: target.criteria || "",
                validateInput: value => (value ? undefined : "Enter search criteria.")
            });
            if (!criteria) {
                continue;
            }
            nextFilter.criteria = criteria;
        } else if (picked.field === "exclude") {
            const exclude = await vscode.window.showInputBox({
                title: `Edit Filter: ${target.name || "Filter"}`,
                prompt: "Optional exclude pattern: Plain text (separate multiple terms with , or |) or /regex/i",
                value: target.exclude || ""
            });
            if (exclude === undefined) {
                continue;
            }
            if (exclude) {
                nextFilter.exclude = exclude;
            } else {
                delete nextFilter.exclude;
            }
        } else if (picked.field === "color") {
            const chosenColor = await pickFilterColor(
                target.color || "",
                filters.filter(f => f.id !== target.id)
            );
            if (chosenColor === undefined) {
                continue;
            }
            nextFilter.color = chosenColor;
        } else if (picked.field === "pinned") {
            nextFilter.pinned = !isPinned;
        }

        const updated = filters.map(f => (f.id === filterId ? nextFilter : f));
        await saveCustomFilters(updated);
    }
}

function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) {
        return "0 B";
    }
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1048576) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / 1048576).toFixed(2)} MB`;
}

async function selectLogFile() {
    const logDirectory = getLogDirectory();
    if (!fs.existsSync(logDirectory)) {
        void vscode.window
            .showWarningMessage(
                `Starfield Papyrus log folder not found: ${logDirectory}`,
                "Choose Papyrus Log Folder..."
            )
            .then(choice => {
                if (choice === "Choose Papyrus Log Folder...") {
                    void chooseLogDirectory();
                }
            });
        return;
    }

    let dirEntries = [];
    try {
        dirEntries = fs.readdirSync(logDirectory, { withFileTypes: true });
    } catch (_) {
        dirEntries = [];
    }

    const logFiles = dirEntries
        .filter(entry => entry.isFile() && isPapyrusLogPath(entry.name))
        .sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
        );

    if (logFiles.length === 0) {
        void vscode.window
            .showInformationMessage(
                `No Papyrus log files found in ${logDirectory}`,
                "Choose Papyrus Log Folder..."
            )
            .then(choice => {
                if (choice === "Choose Papyrus Log Folder...") {
                    void chooseLogDirectory();
                }
            });
        return;
    }

    const currentActivePath = getActiveLogPath();
    const currentNormalized = normalizeFsPathForCompare(currentActivePath);
    const items = logFiles.map(entry => {
        const fullPath = path.join(logDirectory, entry.name);
        let sizeText = "";
        let mtimeText = "";
        try {
            const stat = fs.statSync(fullPath);
            sizeText = formatFileSize(stat.size);
            mtimeText = stat.mtime.toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit"
            });
        } catch (_) {}
        const isCurrent = normalizeFsPathForCompare(fullPath) === currentNormalized;
        const metaParts = [isCurrent ? "Active" : "", sizeText, mtimeText].filter(Boolean);
        return {
            label: `${isCurrent ? "$(check)" : "$(file)"} ${entry.name}`,
            description: metaParts.join(" · "),
            detail: fullPath,
            filePath: fullPath
        };
    });

    const picked = await vscode.window.showQuickPick(items, {
        title: "Switch Active Papyrus Log",
        placeHolder: `Active: ${path.basename(currentActivePath)}`
    });
    if (!picked || !picked.filePath) {
        return;
    }
    setActiveLogPath(picked.filePath);
    await openFullLogWithFallback(picked.filePath);
}

function buildManageFiltersItems() {
    const filters = getCustomFilters();
    const statusBarVisible = shouldShowStatusBarButtons();
    const activeLogName = path.basename(getActiveLogPath());
    const items = [
        { label: "$(add) Add a custom filter", action: "add" },
        {
            label: "$(refresh) Reload all filtered views",
            description: `${sessionsByKey.size} open`,
            action: "reloadAll"
        },
        {
            label: "$(close-all) Close all filtered tabs",
            description: `${sessionsByKey.size} open`,
            action: "closeAll"
        },
        {
            label: "$(clear-all) Clear all open filtered views",
            description: `${sessionsByKey.size} open`,
            action: "clearAll"
        },
        { label: `$(go-to-file) Open full ${activeLogName}`, action: "openFull" },
        {
            label: "$(files) Switch active Papyrus log...",
            description: activeLogName,
            action: "selectLogFile"
        },
        { label: "$(folder-opened) Choose Papyrus log folder", action: "chooseDir" },
        {
            label: "$(layout-statusbar) Toggle status bar log buttons",
            description: statusBarVisible ? "Currently shown" : "Currently hidden",
            action: "toggleStatusBar"
        }
    ];

    if (filters.length > 0) {
        items.push({
            label: "Custom Filters",
            kind: vscode.QuickPickItemKind.Separator
        });
        for (const filter of filters) {
            const key = `custom:${filter.id}`;
            const isPinned = filter.pinned !== false;
            const countText = sharedCountTracker.logExists
                ? sharedCountTracker.getCount(key).toLocaleString("en-US")
                : "Standby";
            items.push({
                label: `$(filter) ${filter.name || "Filter"}`,
                description: `${countText} | ${isPinned ? "Pinned" : "Sidebar only"}`,
                detail: `Criteria: ${filter.criteria || "(all)"}${filter.exclude ? `  |  Exclude: ${filter.exclude}` : ""}  |  Color: ${formatColorDisplay(filter.color)}`,
                action: "openFilter",
                filter,
                buttons: [
                    {
                        iconPath: new vscode.ThemeIcon("edit"),
                        tooltip: "Edit filter",
                        buttonAction: "edit"
                    },
                    {
                        iconPath: new vscode.ThemeIcon(isPinned ? "pinned" : "pin"),
                        tooltip: isPinned ? "Unpin from status bar" : "Pin to status bar",
                        buttonAction: "togglePin"
                    },
                    {
                        iconPath: new vscode.ThemeIcon("trash"),
                        tooltip: "Delete filter",
                        buttonAction: "delete"
                    }
                ]
            });
        }
    }

    return items;
}

async function manageFilters() {
    const qp = vscode.window.createQuickPick();
    qp.title = "Manage Starfield Log Filters";
    qp.placeholder =
        "Choose an action or click a custom filter (row buttons: edit, pin, delete)";
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = buildManageFiltersItems();

    let busy = false;
    qp.onDidTriggerItemButton(async event => {
        if (busy) {
            return;
        }
        const { item, button } = event;
        if (!item || !item.filter || !button) {
            return;
        }
        busy = true;
        try {
            if (button.buttonAction === "edit") {
                qp.hide();
                await editCustomFilterFlow(item.filter.id);
                return;
            }
            if (button.buttonAction === "togglePin") {
                await togglePinCustomFilter(item.filter.id);
                qp.items = buildManageFiltersItems();
                return;
            }
            if (button.buttonAction === "delete") {
                await deleteCustomFilterById(item.filter.id);
                qp.items = buildManageFiltersItems();
            }
        } finally {
            busy = false;
        }
    });

    qp.onDidAccept(async () => {
        const picked = qp.selectedItems[0];
        if (!picked) {
            return;
        }
        qp.hide();

        if (picked.action === "add") {
            await addCustomFilterFlow();
            return;
        }
        if (picked.action === "reloadAll") {
            reloadAllViews();
            return;
        }
        if (picked.action === "closeAll") {
            await closeAllFilteredTabs();
            return;
        }
        if (picked.action === "clearAll") {
            clearAllViews();
            return;
        }
        if (picked.action === "openFull") {
            await openFullLog();
            return;
        }
        if (picked.action === "selectLogFile") {
            await selectLogFile();
            return;
        }
        if (picked.action === "chooseDir") {
            await chooseLogDirectory();
            return;
        }
        if (picked.action === "toggleStatusBar") {
            await toggleStatusBarButtons();
            return;
        }
        if (picked.action === "openFilter" && picked.filter) {
            await openFilterSession({
                key: `custom:${picked.filter.id}`,
                label: picked.filter.name || "Filter",
                criteria: picked.filter.criteria || "",
                exclude: picked.filter.exclude || ""
            });
        }
    });

    qp.onDidHide(() => {
        qp.dispose();
    });

    qp.show();
}

async function chooseLogDirectory() {
    const selected = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Use Papyrus log folder",
        title: "Choose the folder containing Papyrus.0.log"
    });
    if (!selected || selected.length === 0) {
        return;
    }
    await getConfiguration().update(
        "logDirectory",
        selected[0].fsPath,
        vscode.ConfigurationTarget.Global
    );
    activeLogPath = null;
    void vscode.window.showInformationMessage(`Papyrus log folder set to ${selected[0].fsPath}.`);
}

function activate(context) {
    syncLiveContextKey();
    sharedCountTracker.setFilters(getAllFilterDefinitions());

    const filtersTreeView = vscode.window.createTreeView("starfieldLogButtons.filtersView", {
        treeDataProvider: filtersTreeProvider,
        showCollapseAll: false
    });

    context.subscriptions.push(
        filtersTreeView,
        vscode.workspace.registerTextDocumentContentProvider("starfield-log", liveLogProvider),
        vscode.languages.registerDocumentLinkProvider(
            { scheme: "starfield-log" },
            new LogDocumentLinkProvider()
        ),
        vscode.workspace.onDidCloseTextDocument(doc => {
            const uriStr = doc.uri.toString();
            if (ignoreCloseForUris.has(uriStr)) {
                return;
            }
            const session = sessionsByUri.get(uriStr);
            if (session) {
                sessionsByUri.delete(uriStr);
                sessionsByKey.delete(session.key);
                refreshAllUiIndicators();
            }
            liveLogProvider.delete(doc.uri);
        }),
        vscode.window.onDidChangeTextEditorVisibleRanges(event => {
            const editor = event.textEditor;
            if (!editor || editor.document.uri.scheme !== "starfield-log") {
                return;
            }
            applyTimestampDecorations(editor);

            if (!event.visibleRanges || event.visibleRanges.length === 0) {
                return;
            }
            const currentLastVisibleLine = Math.max(...event.visibleRanges.map(r => r.end.line));
            const docLastLine = Math.max(0, editor.document.lineCount - 1);
            const state = getEditorScrollState(editor);

            const shouldPause = evaluateScrollPause({
                currentLastVisibleLine,
                previousLastVisibleLine: state.lastVisibleEndLine,
                docLastLine,
                now: Date.now(),
                suppressUntil: state.suppressUntil
            });
            state.lastVisibleEndLine = currentLastVisibleLine;

            if (shouldPause && isAutoscrollEnabled) {
                setAutoscrollEnabled(false);
            }
        }),
        vscode.window.onDidChangeTextEditorSelection(event => {
            const editor = event.textEditor;
            if (!editor || editor.document.uri.scheme !== "starfield-log") {
                return;
            }
            if (isAutoscrollEnabled && event.selections.some(sel => !sel.isEmpty)) {
                setAutoscrollEnabled(false);
            }
        }),
        vscode.window.onDidChangeVisibleTextEditors(editors => {
            for (const editor of editors) {
                if (editor.document.uri.scheme === "starfield-log") {
                    applyTimestampDecorations(editor);
                }
            }
        }),
        vscode.window.onDidChangeActiveTextEditor(editor => {
            if (!editor || !editor.document || !editor.document.uri) {
                return;
            }
            const uri = editor.document.uri;
            if (uri.scheme === "starfield-log") {
                applyTimestampDecorations(editor);
                return;
            }
            if (uri.scheme === "file" && isPapyrusLogPath(uri.fsPath)) {
                setActiveLogPath(uri.fsPath);
            }
        }),
        new vscode.Disposable(() => {
            stopSharedPoller();
            activeLogPath = null;
            sessionsByKey.clear();
            sessionsByUri.clear();
            ignoreCloseForUris.clear();
            liveLogProvider.clear();
            disposeDynamicResources();
            editorScrollState = new WeakMap();
        })
    );

    registerCustomFilters();
    refreshStatusBarItems();
    startSharedPoller();
    initialPollTimer = setTimeout(() => {
        initialPollTimer = null;
        pollSharedLog();
    }, 0);

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("starfieldLogButtons.customFilters")) {
                registerCustomFilters();
                refreshStatusBarItems();
                void syncCustomSessionsWithConfig();
            }
            if (event.affectsConfiguration("starfieldLogButtons.showStatusBarButtons")) {
                refreshStatusBarItems();
            }
            if (event.affectsConfiguration("starfieldLogButtons.logDirectory")) {
                activeLogPath = null;
                reloadAllViews();
            }
            if (event.affectsConfiguration("starfieldLogButtons.maxDisplayedEntries")) {
                const nextCap = getMaxDisplayedEntries();
                let needsReload = false;
                for (const session of sessionsByKey.values()) {
                    if (
                        session.model.trimmedCount > 0 &&
                        (nextCap === 0 || nextCap > session.model.maxDisplayedEntries)
                    ) {
                        needsReload = true;
                        break;
                    }
                }
                if (needsReload) {
                    reloadAllViews();
                } else {
                    for (const session of sessionsByKey.values()) {
                        session.model.setMaxDisplayedEntries(nextCap);
                    }
                    flushDirtySessions();
                }
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand("starfieldLogButtons.error", () =>
            openFilterSession({ key: "builtin:error", label: "Error", criteria: "error:" })
        ),
        vscode.commands.registerCommand("starfieldLogButtons.warning", () =>
            openFilterSession({ key: "builtin:warning", label: "Warning", criteria: "warning" })
        ),
        vscode.commands.registerCommand("starfieldLogButtons.manageFilters", manageFilters),
        vscode.commands.registerCommand("starfieldLogButtons.addFilter", addCustomFilterFlow),
        vscode.commands.registerCommand("starfieldLogButtons.chooseLogDirectory", chooseLogDirectory),
        vscode.commands.registerCommand("starfieldLogButtons.toggleLivePause", toggleAutoscroll),
        vscode.commands.registerCommand("starfieldLogButtons.pauseAutoscroll", () =>
            setAutoscrollEnabled(false)
        ),
        vscode.commands.registerCommand("starfieldLogButtons.resumeAutoscroll", () =>
            setAutoscrollEnabled(true)
        ),
        vscode.commands.registerCommand("starfieldLogButtons.reloadAllViews", reloadAllViews),
        vscode.commands.registerCommand("starfieldLogButtons.closeAllViews", closeAllFilteredTabs),
        vscode.commands.registerCommand("starfieldLogButtons.clearActiveView", clearActiveView),
        vscode.commands.registerCommand("starfieldLogButtons.openFullLog", openFullLog),
        vscode.commands.registerCommand("starfieldLogButtons.selectLogFile", selectLogFile),
        vscode.commands.registerCommand("starfieldLogButtons.toggleStatusBar", toggleStatusBarButtons),
        vscode.commands.registerCommand("starfieldLogButtons.filterBySelection", filterBySelection),
        vscode.commands.registerCommand("starfieldLogButtons.jumpToLog", jumpToLog),
        vscode.commands.registerCommand("starfieldLogButtons.editFilterItem", arg =>
            editCustomFilterFlow(extractFilterId(arg))
        ),
        vscode.commands.registerCommand("starfieldLogButtons.deleteFilterItem", arg =>
            deleteCustomFilterById(extractFilterId(arg))
        ),
        vscode.commands.registerCommand("starfieldLogButtons.togglePinFilterItem", arg =>
            togglePinCustomFilter(extractFilterId(arg))
        ),
        vscode.commands.registerCommand("starfieldLogButtons.pinFilterItem", arg =>
            togglePinCustomFilter(extractFilterId(arg), true)
        ),
        vscode.commands.registerCommand("starfieldLogButtons.unpinFilterItem", arg =>
            togglePinCustomFilter(extractFilterId(arg), false)
        ),
        vscode.commands.registerCommand("starfieldLogButtons.moveFilterUp", arg =>
            moveCustomFilter(extractFilterId(arg), -1)
        ),
        vscode.commands.registerCommand("starfieldLogButtons.moveFilterDown", arg =>
            moveCustomFilter(extractFilterId(arg), 1)
        )
    );
}

function deactivate() {
    stopSharedPoller();
    activeLogPath = null;
    sessionsByKey.clear();
    sessionsByUri.clear();
    ignoreCloseForUris.clear();
    liveLogProvider.clear();
    disposeDynamicResources();
    editorScrollState = new WeakMap();
    filtersTreeProvider.dispose();
    timestampDecorationType.dispose();
}

exports.activate = activate;
exports.deactivate = deactivate;
