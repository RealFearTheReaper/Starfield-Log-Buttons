const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const {
    DEFAULT_MAX_DISPLAYED_ENTRIES,
    extractTimestamp,
    expandPath,
    resolveDefaultLogDirectory,
    IncrementalLogReader,
    PapyrusEntryGrouper,
    FilteredLogSession,
    evaluateScrollPause
} = require("./lib/logTailer");

const LOG_FILE = "Papyrus.0.log";
const PAPYRUS_LANGUAGE_ID = "starfield-papyrus-log";
const POLL_INTERVAL_MS = 500;
const DECORATION_VIEWPORT_PADDING = 50;
const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 120;

let customFilterDisposables = [];
let statusBarItems = [];
let filterStatusBarEntries = [];
let livePauseStatusBarItem = null;
let isAutoscrollEnabled = true;

const sessionsByKey = new Map();
const sessionsByUri = new Map();
const ignoreCloseForUris = new Set();
let editorScrollState = new WeakMap();

let sharedPollTimer = null;
let sharedReader = new IncrementalLogReader();
let sharedGrouper = new PapyrusEntryGrouper();
let sharedLogPath = "";

const DEFAULT_FILTER_COLORS = ["#ff5555", "#ffd93d"];
const CUSTOM_FILTER_PALETTE = [
    "#50fa7b",
    "#8be9fd",
    "#bd93f9",
    "#ff79c6",
    "#59c2ff",
    "#ff9e64",
    "#4ee5c2",
    "#b3e635",
    "#bb9af7",
    "#7dcfff",
    "#e1acff",
    "#ff8a65",
    "#2ac3de",
    "#7aa2f7"
];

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

function sanitizeTabLabel(label) {
    const cleaned = String(label || "Filter")
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
        .replace(/\s+/g, " ")
        .trim();
    return cleaned || "Filter";
}

function buildFilterUri(key, label) {
    return vscode.Uri.from({
        scheme: "starfield-log",
        path: `/Papyrus - ${sanitizeTabLabel(label)}.log`,
        query: `filter=${encodeURIComponent(key.replace(":", "-"))}`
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

function getLogDirectory() {
    const configuredDirectory = getConfiguration().get("logDirectory", "");
    const raw = typeof configuredDirectory === "string" ? configuredDirectory.trim() : "";
    if (raw) {
        const expanded = expandPath(raw);
        if (
            !fs.existsSync(path.join(expanded, LOG_FILE)) &&
            fs.existsSync(path.join(expanded, "Script", LOG_FILE))
        ) {
            return path.join(expanded, "Script");
        }
        return expanded;
    }
    return resolveDefaultLogDirectory();
}

function getStandbyLines(logDirectory) {
    return [
        `# Waiting for ${LOG_FILE} in ${logDirectory}...`,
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
                link.tooltip = `Jump to ${ts.bracketed} (line ${info.sourceLine}) in ${LOG_FILE}`;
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
            link.tooltip = `Jump to ${ts.bracketed} in ${LOG_FILE}`;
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
    isAutoscrollEnabled = enabled;
    updateLivePauseButton();
    if (isAutoscrollEnabled) {
        scrollToBottomAllVisibleViews();
    }
}

function toggleAutoscroll() {
    setAutoscrollEnabled(!isAutoscrollEnabled);
}

async function openFullLogWithFallback(logPath, targetZeroBasedLine = null) {
    const fileUri = vscode.Uri.file(logPath);
    try {
        const doc = await vscode.workspace.openTextDocument(fileUri);
        const editor = await vscode.window.showTextDocument(doc, { preview: false });
        return { doc, editor, usedLargeFileFallback: false };
    } catch (_) {
        const options = { preview: false };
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
    const logDirectory = getLogDirectory();
    const logPath = path.join(logDirectory, LOG_FILE);
    if (!fs.existsSync(logPath)) {
        void vscode.window
            .showWarningMessage(
                `${LOG_FILE} not found in ${logDirectory}`,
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

    const logDirectory = getLogDirectory();
    const logPath = path.join(logDirectory, LOG_FILE);
    if (!fs.existsSync(logPath)) {
        void vscode.window
            .showErrorMessage(`${LOG_FILE} not found in ${logDirectory}`, "Choose Papyrus Log Folder...")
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
            `Could not find timestamp ${timestamp} in ${LOG_FILE}.`
        );
    }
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
        updateFilterStatusBarItems();
    }
}

function pollSharedLog() {
    if (sessionsByKey.size === 0) {
        stopSharedPoller();
        return;
    }

    const logDirectory = getLogDirectory();
    const logPath = path.join(logDirectory, LOG_FILE);
    let pathChanged = false;
    if (sharedLogPath !== logPath) {
        sharedLogPath = logPath;
        sharedReader.reset();
        sharedGrouper.reset();
        pathChanged = true;
        for (const session of sessionsByKey.values()) {
            session.model.reset();
            session.isStandby = false;
        }
    }

    const activeModels = Array.from(sessionsByKey.values(), s => s.model);
    let result;
    try {
        result = sharedReader.pollStream(logPath, {
            onReset: () => {
                sharedGrouper.reset();
                for (const session of sessionsByKey.values()) {
                    session.model.reset();
                }
            },
            onLine: record => {
                sharedGrouper.ingestLine(record, activeModels);
            }
        });
    } catch (_) {
        return;
    }

    if (!result.exists) {
        for (const session of sessionsByKey.values()) {
            if (!session.isStandby || result.isReset || pathChanged) {
                session.isStandby = true;
                session.model.setStandby(getStandbyLines(logDirectory));
            }
        }
        flushDirtySessions();
        return;
    }

    sharedGrouper.flushPending(activeModels);
    for (const session of sessionsByKey.values()) {
        if (session.isStandby) {
            session.isStandby = false;
            session.model.clearStandby();
        }
    }

    flushDirtySessions();
}

function startSharedPoller() {
    if (!sharedPollTimer && sessionsByKey.size > 0) {
        sharedPollTimer = setInterval(pollSharedLog, POLL_INTERVAL_MS);
    }
}

function stopSharedPoller() {
    if (sharedPollTimer) {
        clearInterval(sharedPollTimer);
        sharedPollTimer = null;
    }
    sharedReader.reset();
    sharedGrouper.reset();
    sharedLogPath = "";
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

    const logDirectory = getLogDirectory();
    const logPath = path.join(logDirectory, LOG_FILE);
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

    if (sessionsByKey.size > 0 && sharedLogPath === logPath) {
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
            model.setStandby(getStandbyLines(logDirectory));
            showMissingDirectoryPrompt(logDirectory);
        }
    } else {
        sharedLogPath = logPath;
        sharedReader.reset();
        sharedGrouper.reset();
        let initialResult;
        try {
            initialResult = sharedReader.pollStream(logPath, {
                onLine: record => sharedGrouper.ingestLine(record, [model])
            });
        } catch (_) {
            initialResult = { exists: false, isReset: false, lineCount: 0 };
        }
        if (initialResult.exists) {
            sharedGrouper.flushPending([model]);
        } else {
            session.isStandby = true;
            model.setStandby(getStandbyLines(logDirectory));
            showMissingDirectoryPrompt(logDirectory);
        }
    }

    sessionsByKey.set(key, session);
    sessionsByUri.set(uri.toString(), session);
    liveLogProvider.update(uri, model.render());
    updateFilterStatusBarItems();

    if (sessionsByKey.size === 1) {
        startSharedPoller();
    }

    await showSessionDocument(session);
}

function reloadAllOpenViews() {
    if (sessionsByKey.size === 0) {
        return;
    }
    const logDirectory = getLogDirectory();
    const logPath = path.join(logDirectory, LOG_FILE);
    sharedLogPath = logPath;
    sharedReader.reset();
    sharedGrouper.reset();

    const maxEntries = getMaxDisplayedEntries();
    for (const session of sessionsByKey.values()) {
        session.isStandby = false;
        session.model.maxDisplayedEntries = maxEntries;
        session.model.reset();
    }

    pollSharedLog();
    updateFilterStatusBarItems();
}

function syncCustomSessionsWithConfig() {
    const filtersByKey = new Map(
        getCustomFilters().map(f => [`custom:${f.id}`, f])
    );

    let needsReload = false;
    for (const session of sessionsByKey.values()) {
        if (!session.key.startsWith("custom:")) {
            continue;
        }
        const updated = filtersByKey.get(session.key);
        if (!updated) {
            continue;
        }
        const nextCriteria = updated.criteria || "";
        const nextExclude = updated.exclude || "";
        const nextLabel = updated.name || "Filter";
        if (
            session.criteria !== nextCriteria ||
            session.exclude !== nextExclude ||
            session.label !== nextLabel
        ) {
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
        }
    }

    if (needsReload) {
        reloadAllOpenViews();
    }
}

function clearSession(session) {
    if (!session) {
        return;
    }
    const logDirectory = getLogDirectory();
    const logPath = path.join(logDirectory, LOG_FILE);
    session.model.reset();
    if (!fs.existsSync(logPath)) {
        session.isStandby = true;
        session.model.setStandby(getStandbyLines(logDirectory));
    } else {
        session.isStandby = false;
    }
    liveLogProvider.update(session.uri, session.model.render());
    updateDecorationsForUri(session.uri);
    updateFilterStatusBarItems();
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

function buildFilterTooltip(entry, resolvedLogPath, session) {
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = false;
    md.appendMarkdown(`**${entry.label}**\n\n`);
    md.appendMarkdown(`- **Criteria:** \`${entry.criteria || "(all)"}\`\n`);
    if (entry.exclude) {
        md.appendMarkdown(`- **Exclude:** \`${entry.exclude}\`\n`);
    }
    md.appendMarkdown(`- **Log:** \`${resolvedLogPath}\`\n`);
    if (session) {
        const count = session.model.totalMatchedCount;
        const status = session.isStandby ? "Standby (waiting for log)" : `${count.toLocaleString("en-US")} matched`;
        md.appendMarkdown(`- **Tab Status:** ${status}`);
    } else {
        md.appendMarkdown("- **Tab Status:** Closed (click to open)");
    }
    return md;
}

function updateFilterStatusBarItems() {
    const resolvedLogPath = path.join(getLogDirectory(), LOG_FILE);
    for (const entry of filterStatusBarEntries) {
        const session = sessionsByKey.get(entry.key);
        if (session && !session.isStandby) {
            entry.item.text = `$(filter) ${entry.label} (${session.model.totalMatchedCount})`;
        } else {
            entry.item.text = `$(filter) ${entry.label}`;
        }
        entry.item.tooltip = buildFilterTooltip(entry, resolvedLogPath, session);
    }
}

function refreshStatusBarItems() {
    statusBarItems.forEach(item => item.dispose());
    statusBarItems = [];
    filterStatusBarEntries = [];
    livePauseStatusBarItem = null;

    if (!shouldShowStatusBarButtons()) {
        return;
    }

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

    const standardButtons = [
        {
            key: "builtin:error",
            label: "Error",
            criteria: "error:",
            exclude: "",
            command: "starfieldLogButtons.error",
            color: "#ff5555",
            priority: 990
        },
        {
            key: "builtin:warning",
            label: "Warning",
            criteria: "warning",
            exclude: "",
            command: "starfieldLogButtons.warning",
            color: "#ffd93d",
            priority: 980
        }
    ];

    standardButtons.forEach(btn => {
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
            item
        });
    });

    const customFilters = getCustomFilters();
    customFilters.forEach((filter, index) => {
        const color = filter.color || CUSTOM_FILTER_PALETTE[index % CUSTOM_FILTER_PALETTE.length];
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
    await getConfiguration().update(
        "showStatusBarButtons",
        !current,
        vscode.ConfigurationTarget.Global
    );
}

async function manageFilters() {
    const filters = getCustomFilters();
    const statusBarVisible = shouldShowStatusBarButtons();
    const actions = [
        { label: "Add a custom filter", action: "add" },
        ...(filters.length > 0
            ? [
                  { label: "Edit a custom filter", action: "edit" },
                  { label: "Remove a custom filter", action: "remove" }
              ]
            : []),
        {
            label: "Clear all open filtered views",
            description: `${sessionsByKey.size} open`,
            action: "clearAll"
        },
        { label: "Open full Papyrus.0.log", action: "openFull" },
        { label: "Choose Papyrus log folder", action: "chooseDir" },
        {
            label: "Toggle status bar log buttons",
            description: statusBarVisible ? "Currently shown" : "Currently hidden",
            action: "toggleStatusBar"
        }
    ];

    const picked = await vscode.window.showQuickPick(actions, {
        placeHolder: "Choose a Starfield Log Buttons action"
    });
    if (!picked) {
        return;
    }

    if (picked.action === "add") {
        const name = await vscode.window.showInputBox({
            prompt: "Button name",
            placeHolder: "For example: DarkStar or Ship repairs",
            validateInput: value => (value.trim() ? undefined : "Enter a button name.")
        });
        if (!name) {
            return;
        }
        const criteria = await vscode.window.showInputBox({
            prompt: "Criteria to find in Papyrus.0.log (plain text or /regex/i)",
            placeHolder: "For example: [DS.TGO] or /error|exception/i",
            validateInput: value => (value ? undefined : "Enter search criteria.")
        });
        if (!criteria) {
            return;
        }
        const exclude = await vscode.window.showInputBox({
            prompt: "Optional exclude pattern (plain text or /regex/i, leave blank for none)",
            placeHolder: "For example: Cannot open store for class"
        });
        if (exclude === undefined) {
            return;
        }
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const color = assignUniqueColor(filters);
        const filter = {
            id,
            name: name.trim(),
            criteria,
            ...(exclude ? { exclude } : {}),
            color
        };
        await saveCustomFilters([...filters, filter]);
        void vscode.window.showInformationMessage(`Added filter "${filter.name}".`);
        return;
    }

    if (picked.action === "edit") {
        const selected = await vscode.window.showQuickPick(
            filters.map(filter => ({
                label: filter.name,
                description: `Criteria: "${filter.criteria}"${filter.exclude ? ` | Exclude: "${filter.exclude}"` : ""}`,
                detail: `Color: ${filter.color || "Auto"}`,
                filter
            })),
            { placeHolder: "Choose a custom filter to edit" }
        );
        if (!selected) {
            return;
        }
        const targetFilter = selected.filter;
        const name = await vscode.window.showInputBox({
            prompt: "Button name",
            value: targetFilter.name || "",
            validateInput: value => (value.trim() ? undefined : "Enter a button name.")
        });
        if (!name) {
            return;
        }
        const criteria = await vscode.window.showInputBox({
            prompt: "Criteria (plain text or /regex/i)",
            value: targetFilter.criteria || "",
            validateInput: value => (value ? undefined : "Enter search criteria.")
        });
        if (!criteria) {
            return;
        }
        const exclude = await vscode.window.showInputBox({
            prompt: "Optional exclude pattern (plain text or /regex/i, leave blank for none)",
            value: targetFilter.exclude || ""
        });
        if (exclude === undefined) {
            return;
        }
        const color = await vscode.window.showInputBox({
            prompt: "Status bar color (hex or CSS color, leave blank for auto)",
            value: targetFilter.color || ""
        });
        if (color === undefined) {
            return;
        }

        const updated = filters.map(f => {
            if (f.id !== targetFilter.id) {
                return f;
            }
            const next = {
                id: f.id,
                name: name.trim(),
                criteria,
                color: color.trim() || assignUniqueColor(filters.filter(other => other.id !== f.id))
            };
            if (exclude) {
                next.exclude = exclude;
            }
            return next;
        });
        await saveCustomFilters(updated);
        void vscode.window.showInformationMessage(`Updated filter "${name.trim()}".`);
        return;
    }

    if (picked.action === "remove") {
        const selected = await vscode.window.showQuickPick(
            filters.map(filter => ({
                label: filter.name,
                description: `Criteria: "${filter.criteria}"`,
                detail: `Color: ${filter.color || "Auto"}`,
                filter
            })),
            { placeHolder: "Choose a custom filter to remove" }
        );
        if (!selected) {
            return;
        }
        await saveCustomFilters(filters.filter(filter => filter.id !== selected.filter.id));
        void vscode.window.showInformationMessage(`Removed filter "${selected.filter.name}".`);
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

    if (picked.action === "chooseDir") {
        await chooseLogDirectory();
        return;
    }

    if (picked.action === "toggleStatusBar") {
        await toggleStatusBarButtons();
    }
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
    void vscode.window.showInformationMessage(`Papyrus log folder set to ${selected[0].fsPath}.`);
}

function activate(context) {
    context.subscriptions.push(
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
                if (sessionsByKey.size === 0) {
                    stopSharedPoller();
                }
                updateFilterStatusBarItems();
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
            if (editor && editor.document.uri.scheme === "starfield-log") {
                applyTimestampDecorations(editor);
            }
        }),
        new vscode.Disposable(() => {
            stopSharedPoller();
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

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("starfieldLogButtons.customFilters")) {
                registerCustomFilters();
                refreshStatusBarItems();
                syncCustomSessionsWithConfig();
            }
            if (event.affectsConfiguration("starfieldLogButtons.showStatusBarButtons")) {
                refreshStatusBarItems();
            }
            if (event.affectsConfiguration("starfieldLogButtons.logDirectory")) {
                reloadAllOpenViews();
                updateFilterStatusBarItems();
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
                    reloadAllOpenViews();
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
        vscode.commands.registerCommand("starfieldLogButtons.chooseLogDirectory", chooseLogDirectory),
        vscode.commands.registerCommand("starfieldLogButtons.toggleLivePause", toggleAutoscroll),
        vscode.commands.registerCommand("starfieldLogButtons.clearActiveView", clearActiveView),
        vscode.commands.registerCommand("starfieldLogButtons.openFullLog", openFullLog),
        vscode.commands.registerCommand("starfieldLogButtons.toggleStatusBar", toggleStatusBarButtons),
        vscode.commands.registerCommand("starfieldLogButtons.jumpToLog", jumpToLog)
    );
}

function deactivate() {
    stopSharedPoller();
    sessionsByKey.clear();
    sessionsByUri.clear();
    ignoreCloseForUris.clear();
    liveLogProvider.clear();
    disposeDynamicResources();
    editorScrollState = new WeakMap();
    timestampDecorationType.dispose();
}

exports.activate = activate;
exports.deactivate = deactivate;
