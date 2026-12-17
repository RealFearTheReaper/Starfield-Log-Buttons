const fs = require("fs");
const os = require("os");
const path = require("path");
const { StringDecoder } = require("string_decoder");

const HEADER_SIG_BYTES = 128;
const DEFAULT_CHUNK_SIZE = 65536;
const MAX_ENTRY_LINES = 256;
const DEFAULT_MAX_DISPLAYED_ENTRIES = 5000;

const TIMESTAMP_HEADER_RE = /^\s*\[((?:\d{1,2}\/\d{1,2}\/\d{4}\s*-\s*)?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?:\s*[AP]M)?)\]/i;
const REGEX_LITERAL_RE = /^\/(.+)\/([igmsu]*)$/;
const PAPYRUS_LOG_FILENAME_RE = /^Papyrus(?:\.\d+)?\.log$/i;

function isWindowsPath(p) {
    return /^[A-Za-z]:(?:[\\/]|$)/.test(p) || /^\\\\/.test(p);
}

function getCrossPlatformBasename(filePath) {
    if (typeof filePath !== "string") {
        return "";
    }
    const trimmed = filePath.trim();
    if (!trimmed) {
        return "";
    }
    const pMod = isWindowsPath(trimmed) || trimmed.includes("\\") ? path.win32 : path.posix;
    return pMod.basename(trimmed);
}

/**
 * Return true when filePath refers to a Starfield Papyrus log file
 * (Papyrus.log or Papyrus.<N>.log, case-insensitive) and not a virtual URI scheme.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isPapyrusLogPath(filePath) {
    if (typeof filePath !== "string") {
        return false;
    }
    const trimmed = filePath.trim();
    if (!trimmed) {
        return false;
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(trimmed)) {
        return false;
    }
    const base = getCrossPlatformBasename(trimmed);
    return PAPYRUS_LOG_FILENAME_RE.test(base);
}

/**
 * Format the status-bar Home button label for the active Papyrus log path.
 * Returns "📜 Log" for Papyrus.0.log (or missing) and "📜 Papyrus.<N>" for rotated logs.
 *
 * @param {string} logPath
 * @returns {string}
 */
function formatHomeLogLabel(logPath) {
    const base = getCrossPlatformBasename(logPath);
    if (!base || base.toLowerCase() === "papyrus.0.log") {
        return "📜 Log";
    }
    const stem = base.replace(/\.log$/i, "");
    return `📜 ${stem}`;
}

/**
 * Extract a Papyrus timestamp prefix from a log line if present.
 *
 * @param {string} line
 * @returns {{ timestamp: string, bracketed: string, startCol: number, endCol: number } | null}
 */
function extractTimestamp(line) {
    if (!line) {
        return null;
    }
    const match = TIMESTAMP_HEADER_RE.exec(line);
    if (!match) {
        return null;
    }
    const startCol = line.indexOf("[");
    const endCol = line.indexOf("]", startCol) + 1;
    if (startCol === -1 || endCol <= startCol) {
        return null;
    }
    return {
        timestamp: match[1],
        bracketed: `[${match[1]}]`,
        startCol,
        endCol
    };
}

/**
 * Expand Windows environment variables (%USERPROFILE%, %USER%, %USERNAME%, %VAR%)
 * and leading tilde (~) in a configured directory path, normalizing consistently
 * for Windows-flavored vs POSIX-flavored paths regardless of host OS.
 *
 * @param {string} inputPath
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [homedir]
 * @returns {string}
 */
function expandPath(inputPath, env = process.env, homedir = os.homedir()) {
    if (typeof inputPath !== "string") {
        return "";
    }
    let raw = inputPath.trim();
    if (
        (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
        (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
    ) {
        raw = raw.slice(1, -1).trim();
    }
    if (!raw) {
        return "";
    }

    const hasWindowsEnvSyntax = /%[^%]+%/.test(raw);
    const homeStr = homedir || "";
    const homeIsWindows = isWindowsPath(homeStr) || homeStr.includes("\\");
    const inputHasBackslash = raw.includes("\\");

    let expanded = raw.replace(/%([^%]+)%/g, (_, name) => {
        const upper = name.toUpperCase();
        if (upper === "USER") {
            return env.USERPROFILE || env.HOME || homeStr;
        }
        if (env[name]) {
            return env[name];
        }
        if (env[upper]) {
            return env[upper];
        }
        if (upper === "USERPROFILE") {
            return homeStr;
        }
        return `%${name}%`;
    });

    if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
        const tildeMod = homeIsWindows || expanded.startsWith("~\\") ? path.win32 : path.posix;
        expanded = tildeMod.join(homeStr, expanded.slice(1));
    }

    const useWin32 =
        isWindowsPath(expanded) ||
        (homeIsWindows && (hasWindowsEnvSyntax || inputHasBackslash || raw.startsWith("~"))) ||
        (inputHasBackslash && !expanded.startsWith("/"));

    if (useWin32) {
        return path.win32.normalize(expanded);
    }

    if (hasWindowsEnvSyntax) {
        expanded = expanded.replace(/\\/g, "/");
    }
    return path.posix.normalize(expanded);
}

/**
 * Resolve the default Starfield Papyrus log directory, supporting standard Windows
 * Documents + OneDrive fallbacks as well as Linux Steam/Proton compatdata/1716740.
 *
 * @param {(p: string) => boolean} [existsFn]
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [homedir]
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
function resolveDefaultLogDirectory(
    existsFn = fs.existsSync,
    env = process.env,
    homedir = os.homedir(),
    platform = process.platform
) {
    const homeStr = homedir || "";
    const homeIsWindows = isWindowsPath(homeStr) || homeStr.includes("\\");
    const effectivePlatform = homeIsWindows ? "win32" : platform;
    const useWin32 = effectivePlatform === "win32";
    const pMod = useWin32 ? path.win32 : path.posix;

    const suffix = pMod.join("Documents", "My Games", "Starfield", "Logs", "Script");
    const standard = pMod.join(homeStr, suffix);
    const standardCandidates = [standard];

    if (env.OneDriveConsumer) {
        standardCandidates.push(pMod.join(env.OneDriveConsumer, suffix));
    }
    if (env.OneDrive) {
        standardCandidates.push(pMod.join(env.OneDrive, suffix));
    }
    standardCandidates.push(pMod.join(homeStr, "OneDrive", suffix));

    const protonSuffix = path.posix.join(
        "pfx",
        "drive_c",
        "users",
        "steamuser",
        "Documents",
        "My Games",
        "Starfield",
        "Logs",
        "Script"
    );
    const steamCompatSuffix = path.posix.join("steamapps", "compatdata", "1716740", protonSuffix);
    const protonCandidates = [];

    if (env.STEAM_COMPAT_DATA_PATH) {
        const compatBase = path.posix.normalize(env.STEAM_COMPAT_DATA_PATH.trim());
        protonCandidates.push(path.posix.join(compatBase, protonSuffix));
        protonCandidates.push(path.posix.join(compatBase, "1716740", protonSuffix));
    }

    if (!homeIsWindows && homeStr) {
        protonCandidates.push(path.posix.join(homeStr, ".local", "share", "Steam", steamCompatSuffix));
        protonCandidates.push(path.posix.join(homeStr, ".steam", "steam", steamCompatSuffix));
        protonCandidates.push(
            path.posix.join(
                homeStr,
                ".var",
                "app",
                "com.valvesoftware.Steam",
                ".local",
                "share",
                "Steam",
                steamCompatSuffix
            )
        );
    }

    const candidates =
        effectivePlatform === "linux"
            ? [...protonCandidates, ...standardCandidates]
            : useWin32
              ? [...standardCandidates]
              : [...standardCandidates, ...protonCandidates];

    const fallback =
        effectivePlatform === "linux" && protonCandidates.length > 0
            ? path.posix.normalize(protonCandidates[0])
            : pMod.normalize(standard);

    const seen = new Set();
    for (const candidate of candidates) {
        const normalized = isWindowsPath(candidate) || useWin32
            ? path.win32.normalize(candidate)
            : path.posix.normalize(candidate);
        if (seen.has(normalized)) {
            continue;
        }
        seen.add(normalized);
        if (existsFn(normalized)) {
            return normalized;
        }
    }

    return fallback;
}

/**
 * Compile a literal, multi-term (, or | separated), or /pattern/flags matcher.
 * Invalid regex syntax safely falls back to literal case-insensitive substring matching.
 *
 * @param {string} patternStr
 */
function compileMatcher(patternStr) {
    if (!patternStr) {
        return null;
    }
    const trimmed = patternStr.trim();
    let regexFallback = false;

    if (trimmed.startsWith("/")) {
        const regexMatch = REGEX_LITERAL_RE.exec(trimmed);
        if (regexMatch) {
            const [, body, rawFlags] = regexMatch;
            try {
                new RegExp(body, rawFlags);
                const execFlags = rawFlags.replace(/g/g, "");
                const regex = new RegExp(body, execFlags);
                return {
                    isRegex: true,
                    isMultiTerm: false,
                    regexFallback: false,
                    raw: patternStr,
                    test(line) {
                        if (!line) {
                            return false;
                        }
                        return regex.test(line);
                    }
                };
            } catch (_) {
                regexFallback = true;
            }
        }
    }

    if (!regexFallback && /[,|]/.test(patternStr)) {
        const rawTerms = patternStr
            .split(/[,|]/)
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
        if (rawTerms.length >= 2) {
            const terms = Array.from(new Set(rawTerms));
            return {
                isRegex: false,
                isMultiTerm: true,
                terms,
                regexFallback: false,
                raw: patternStr,
                test(line) {
                    if (!line) {
                        return false;
                    }
                    const lower = line.toLowerCase();
                    return terms.some(t => lower.includes(t));
                }
            };
        }
    }

    const needle = patternStr.toLowerCase();
    return {
        isRegex: false,
        isMultiTerm: false,
        regexFallback,
        raw: patternStr,
        test(line) {
            if (!line) {
                return false;
            }
            return line.toLowerCase().includes(needle);
        }
    };
}

/**
 * Compile criteria + optional exclude matchers for a log filter.
 *
 * @param {{ criteria?: string, exclude?: string }} [options]
 */
function compileFilterSpec(options = {}) {
    const criteriaMatcher = compileMatcher(options.criteria || "");
    const excludeMatcher = compileMatcher(options.exclude || "");

    return {
        criteriaMatcher,
        excludeMatcher,
        matchesCriteria(line) {
            if (!criteriaMatcher) {
                return true;
            }
            return criteriaMatcher.test(line);
        },
        matchesExclude(line) {
            if (!excludeMatcher) {
                return false;
            }
            return excludeMatcher.test(line);
        }
    };
}

/**
 * Match a single log line against criteria (literal or /regex/flags) and optional exclude.
 * Ignores empty lines when criteria or exclude is non-empty.
 *
 * @param {string} line
 * @param {string} marker
 * @param {string} [exclude]
 * @returns {boolean}
 */
function lineMatchesMarker(line, marker, exclude = "") {
    if (!marker && !exclude) {
        return true;
    }
    if (!line) {
        return false;
    }
    const spec = compileFilterSpec({ criteria: marker, exclude });
    if (spec.matchesExclude(line)) {
        return false;
    }
    return spec.matchesCriteria(line);
}

/**
 * Incremental byte-offset reader for growing log files.
 * Decodes and splits lines incrementally inside 64 KiB chunks, tracks exact 1-based
 * sourceLine numbers, decodes multi-byte UTF-8 across chunk/poll boundaries, and
 * detects truncation, header replacement, or ENOENT disappearance/recreation resets.
 */
class IncrementalLogReader {
    constructor(options = {}) {
        this.chunkSize = Math.max(1, options.chunkSize || DEFAULT_CHUNK_SIZE);
        this.reset();
    }

    reset() {
        this.offset = 0;
        this.headerSig = "";
        this.remainder = "";
        this.currentLine = 1;
        this.pendingResetOnReappear = false;
        this.decoder = new StringDecoder("utf8");
    }

    /**
     * Stream newly appended lines in bounded chunks without materializing a single
     * large decoded file string in memory.
     *
     * @param {string} logPath
     * @param {{ maxOffset?: number, onReset?: () => void, onLine?: (record: { text: string, sourceLine: number }) => void }} [options]
     * @returns {{ exists: boolean, isReset: boolean, lineCount: number }}
     */
    pollStream(logPath, options = {}) {
        const maxOffset = options.maxOffset !== undefined ? options.maxOffset : Infinity;
        const onReset = options.onReset;
        const onLine = options.onLine;

        let stat;
        try {
            stat = fs.statSync(logPath);
        } catch (err) {
            if (err && err.code === "ENOENT") {
                const hadState =
                    this.offset > 0 ||
                    this.headerSig.length > 0 ||
                    this.remainder.length > 0;
                if (hadState) {
                    this.reset();
                    this.pendingResetOnReappear = true;
                    if (onReset) {
                        onReset();
                    }
                    return { exists: false, isReset: true, lineCount: 0 };
                }
                return { exists: false, isReset: false, lineCount: 0 };
            }
            throw err;
        }

        const effectiveSize = Math.min(stat.size, maxOffset);
        let isReset = false;

        const fd = fs.openSync(logPath, "r");
        try {
            let currentHeaderSig = "";
            const headerLen = Math.min(HEADER_SIG_BYTES, effectiveSize);
            if (headerLen > 0) {
                const headerBuf = Buffer.allocUnsafe(headerLen);
                const headerBytes = fs.readSync(fd, headerBuf, 0, headerLen, 0);
                currentHeaderSig = headerBuf.subarray(0, headerBytes).toString("latin1");
            }

            const headerChanged =
                this.offset > 0 &&
                this.headerSig.length > 0 &&
                !currentHeaderSig.startsWith(this.headerSig);

            if (this.pendingResetOnReappear || effectiveSize < this.offset || headerChanged) {
                isReset = true;
                this.pendingResetOnReappear = false;
                this.offset = 0;
                this.remainder = "";
                this.currentLine = 1;
                this.decoder = new StringDecoder("utf8");
            }

            this.headerSig = currentHeaderSig;

            if (isReset && onReset) {
                onReset();
            }

            if (effectiveSize <= this.offset) {
                return { exists: true, isReset, lineCount: 0 };
            }

            const totalToRead = effectiveSize - this.offset;
            const buf = Buffer.allocUnsafe(Math.min(this.chunkSize, totalToRead));
            let pos = this.offset;
            let lineCount = 0;

            while (pos < effectiveSize) {
                const toRead = Math.min(buf.length, effectiveSize - pos);
                const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
                if (bytesRead <= 0) {
                    break;
                }
                pos += bytesRead;

                const chunkText = this.decoder.write(buf.subarray(0, bytesRead));
                if (!chunkText) {
                    continue;
                }

                let searchFrom = 0;
                let newlineIdx = chunkText.indexOf("\n", searchFrom);
                if (newlineIdx === -1) {
                    this.remainder += chunkText;
                } else {
                    while (newlineIdx !== -1) {
                        let line = this.remainder + chunkText.slice(searchFrom, newlineIdx);
                        this.remainder = "";
                        if (line.endsWith("\r")) {
                            line = line.slice(0, -1);
                        }
                        const sourceLine = this.currentLine;
                        this.currentLine += 1;
                        lineCount += 1;
                        if (onLine) {
                            onLine({ text: line, sourceLine });
                        }
                        searchFrom = newlineIdx + 1;
                        newlineIdx = chunkText.indexOf("\n", searchFrom);
                    }
                    if (searchFrom < chunkText.length) {
                        this.remainder = chunkText.slice(searchFrom);
                    }
                }
            }

            this.offset = pos;
            return { exists: true, isReset, lineCount };
        } finally {
            fs.closeSync(fd);
        }
    }

    /**
     * Poll logPath and return collected newline-terminated lines and lineRecords.
     *
     * @param {string} logPath
     * @param {number} [maxOffset] Optional upper byte offset cap (used to sync new tabs)
     * @returns {{ exists: boolean, isReset: boolean, lines: string[], lineRecords: Array<{ text: string, sourceLine: number }> }}
     */
    poll(logPath, maxOffset = Infinity) {
        const lines = [];
        const lineRecords = [];
        const result = this.pollStream(logPath, {
            maxOffset,
            onLine: record => {
                lines.push(record.text);
                lineRecords.push(record);
            }
        });
        return {
            exists: result.exists,
            isReset: result.isReset,
            lines,
            lineRecords
        };
    }
}

/**
 * Groups multi-line Papyrus entries (timestamped header + stack:/continuation frames)
 * across both single polls and 500ms poll boundaries, with a per-entry line cap.
 */
class PapyrusEntryGrouper {
    constructor(options = {}) {
        this.maxEntryLines = Math.max(1, options.maxEntryLines || MAX_ENTRY_LINES);
        this.reset();
    }

    reset() {
        this.nextEntryId = 1;
        this.activeEntry = null;
    }

    _dispatchActiveEntry(sessions) {
        const entry = this.activeEntry;
        if (!entry) {
            return;
        }
        const newLines = entry.bufferedLines.slice(entry.flushedLineCount);
        if (newLines.length === 0) {
            return;
        }

        for (const session of sessions) {
            if (entry.excludedSessions.has(session.key)) {
                continue;
            }
            if (entry.emittedToSessions.has(session.key)) {
                if (newLines.some(line => session.matchesExclude(line))) {
                    entry.excludedSessions.add(session.key);
                    continue;
                }
                session.appendToEntry(entry.entryId, newLines);
                continue;
            }

            if (entry.bufferedLines.some(line => session.matchesExclude(line))) {
                entry.excludedSessions.add(session.key);
                continue;
            }
            if (entry.bufferedLines.some(line => session.matchesCriteria(line))) {
                entry.emittedToSessions.add(session.key);
                session.addEntry({
                    entryId: entry.entryId,
                    sourceLine: entry.sourceLine,
                    timestamp: entry.timestamp,
                    lines: [...entry.bufferedLines]
                });
            }
        }

        entry.flushedLineCount = entry.bufferedLines.length;
    }

    _dispatchStandaloneLine(record, sessions) {
        const entryId = this.nextEntryId++;
        for (const session of sessions) {
            if (session.matchesExclude(record.text)) {
                continue;
            }
            if (session.matchesCriteria(record.text)) {
                session.addEntry({
                    entryId,
                    sourceLine: record.sourceLine,
                    timestamp: "",
                    lines: [record.text]
                });
            }
        }
    }

    /**
     * Ingest one { text, sourceLine } record from IncrementalLogReader.
     *
     * @param {{ text: string, sourceLine: number }} record
     * @param {Iterable<FilteredLogSession>} sessions
     */
    ingestLine(record, sessions) {
        const ts = extractTimestamp(record.text);
        if (ts) {
            this._dispatchActiveEntry(sessions);
            this.activeEntry = {
                entryId: this.nextEntryId++,
                sourceLine: record.sourceLine,
                timestamp: ts.bracketed,
                bufferedLines: [record.text],
                flushedLineCount: 0,
                emittedToSessions: new Set(),
                excludedSessions: new Set()
            };
            return;
        }

        if (this.activeEntry && this.activeEntry.bufferedLines.length < this.maxEntryLines) {
            this.activeEntry.bufferedLines.push(record.text);
            return;
        }

        this._dispatchActiveEntry(sessions);
        this.activeEntry = null;
        this._dispatchStandaloneLine(record, sessions);
    }

    /**
     * Flush any newly buffered lines of the open active entry to sessions at poll end.
     *
     * @param {Iterable<FilteredLogSession>} sessions
     */
    flushPending(sessions) {
        this._dispatchActiveEntry(sessions);
    }

    /**
     * Align a newly opened tab's active-entry tracking with the shared grouper
     * after catching up to sharedReader.offset.
     *
     * @param {FilteredLogSession} session
     * @param {PapyrusEntryGrouper} initialGrouper
     */
    adoptSessionState(session, initialGrouper) {
        if (!this.activeEntry || !initialGrouper || !initialGrouper.activeEntry) {
            return;
        }
        if (this.activeEntry.sourceLine !== initialGrouper.activeEntry.sourceLine) {
            return;
        }
        if (initialGrouper.activeEntry.excludedSessions.has(session.key)) {
            this.activeEntry.excludedSessions.add(session.key);
        }
        if (initialGrouper.activeEntry.emittedToSessions.has(session.key)) {
            this.activeEntry.emittedToSessions.add(session.key);
            session.remapEntryId(initialGrouper.activeEntry.entryId, this.activeEntry.entryId);
        }
    }
}

/**
 * Bounded per-filter session model storing structured multi-line entries in an
 * amortized O(1) ring buffer with virtualLine -> { sourceLine, timestamp, headerPreview } mapping.
 */
class FilteredLogSession {
    constructor(options = {}) {
        this.key = options.key || "";
        this.label = options.label || "";
        this.criteria = options.criteria || "";
        this.exclude = options.exclude || "";
        this.maxDisplayedEntries =
            Number.isInteger(options.maxDisplayedEntries) && options.maxDisplayedEntries >= 0
                ? options.maxDisplayedEntries
                : DEFAULT_MAX_DISPLAYED_ENTRIES;
        this.spec = compileFilterSpec({ criteria: this.criteria, exclude: this.exclude });
        this.entries = [];
        this.head = 0;
        this.entriesById = new Map();
        this.totalMatchedCount = 0;
        this.trimmedCount = 0;
        this.standbyHeaderLines = [];
        this.lineMap = new Map();
        this.cachedText = "";
        this.dirty = false;
    }

    matchesCriteria(line) {
        return this.spec.matchesCriteria(line);
    }

    matchesExclude(line) {
        return this.spec.matchesExclude(line);
    }

    setMaxDisplayedEntries(value) {
        this.maxDisplayedEntries =
            Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_DISPLAYED_ENTRIES;
        this._enforceCap();
        this.dirty = true;
    }

    setStandby(lines) {
        this.reset();
        this.standbyHeaderLines = Array.isArray(lines) ? [...lines] : [];
        this.dirty = true;
    }

    clearStandby() {
        if (this.standbyHeaderLines.length > 0) {
            this.standbyHeaderLines = [];
            this.dirty = true;
        }
    }

    reset() {
        this.entries = [];
        this.head = 0;
        this.entriesById.clear();
        this.totalMatchedCount = 0;
        this.trimmedCount = 0;
        this.standbyHeaderLines = [];
        this.lineMap.clear();
        this.cachedText = "";
        this.dirty = true;
    }

    getActiveEntryCount() {
        return this.entries.length - this.head;
    }

    addEntry({ entryId, sourceLine, timestamp, lines }) {
        this.standbyHeaderLines = [];
        const entry = {
            entryId,
            sourceLine,
            timestamp: timestamp || "",
            lines: [...lines]
        };
        this.entries.push(entry);
        this.entriesById.set(entryId, entry);
        this.totalMatchedCount += 1;
        this._enforceCap();
        this.dirty = true;
    }

    appendToEntry(entryId, newLines) {
        if (!newLines || newLines.length === 0) {
            return false;
        }
        const entry = this.entriesById.get(entryId);
        if (!entry) {
            return false;
        }
        entry.lines.push(...newLines);
        this.dirty = true;
        return true;
    }

    remapEntryId(oldEntryId, newEntryId) {
        if (oldEntryId === newEntryId) {
            return;
        }
        const entry = this.entriesById.get(oldEntryId);
        if (!entry) {
            return;
        }
        this.entriesById.delete(oldEntryId);
        entry.entryId = newEntryId;
        this.entriesById.set(newEntryId, entry);
    }

    _enforceCap() {
        if (this.maxDisplayedEntries <= 0) {
            return;
        }
        const activeCount = this.entries.length - this.head;
        if (activeCount <= this.maxDisplayedEntries) {
            return;
        }
        const toDrop = activeCount - this.maxDisplayedEntries;
        for (let i = 0; i < toDrop; i++) {
            const dropped = this.entries[this.head + i];
            if (dropped) {
                this.entriesById.delete(dropped.entryId);
            }
        }
        this.head += toDrop;
        this.trimmedCount += toDrop;
        if (this.head >= 1024 && this.head * 2 >= this.entries.length) {
            this.entries = this.entries.slice(this.head);
            this.head = 0;
        }
    }

    render() {
        this.lineMap.clear();
        if (this.getActiveEntryCount() === 0 && this.standbyHeaderLines.length > 0) {
            this.cachedText = `${this.standbyHeaderLines.join("\n")}\n`;
            this.dirty = false;
            return this.cachedText;
        }

        const outputLines = [];
        if (this.trimmedCount > 0 && this.maxDisplayedEntries > 0) {
            outputLines.push(
                `# Showing latest ${this.maxDisplayedEntries.toLocaleString("en-US")} matched entries (0 = unlimited in starfieldLogButtons.maxDisplayedEntries)`
            );
        }

        for (let i = this.head; i < this.entries.length; i++) {
            const entry = this.entries[i];
            const headerVirtualLine = outputLines.length;
            for (const line of entry.lines) {
                outputLines.push(line);
            }
            if (entry.timestamp) {
                const firstLine = entry.lines[0] || "";
                this.lineMap.set(headerVirtualLine, {
                    sourceLine: entry.sourceLine,
                    timestamp: entry.timestamp,
                    headerPreview: firstLine.slice(0, 160)
                });
            }
        }

        this.cachedText = outputLines.length > 0 ? `${outputLines.join("\n")}\n` : "";
        this.dirty = false;
        return this.cachedText;
    }
}

function formatScaledTenths(tenths, suffix) {
    const whole = Math.floor(tenths / 10);
    const frac = tenths % 10;
    return frac === 0 ? `${whole}${suffix}` : `${whole}.${frac}${suffix}`;
}

/**
 * Format a match count compactly for status-bar buttons using pure integer floor math:
 * - 0..999 -> exact integer string ("0", "42", "999")
 * - 1,000..999,999 -> floored to 1 decimal in thousands, dropping ".0" ("1k", "4.9k", "12.5k")
 * - >= 1,000,000 -> floored to 1 decimal in millions, dropping ".0" ("1M", "1.2M")
 *
 * @param {number} count
 * @returns {string}
 */
function formatCompactCount(count) {
    const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (n < 1000) {
        return String(n);
    }
    if (n < 1000000) {
        return formatScaledTenths(Math.floor(n / 100), "k");
    }
    return formatScaledTenths(Math.floor(n / 100000), "M");
}

/**
 * Lightweight count-only sink compatible with PapyrusEntryGrouper.
 * Uses a "count:<filterKey>" grouper key so it can share the same reader/grouper
 * stream as open FilteredLogSession instances without key collisions.
 */
class CountOnlyFilterSink {
    constructor({ key, criteria = "", exclude = "" }) {
        this.filterKey = key;
        this.key = `count:${key}`;
        this.criteria = criteria;
        this.exclude = exclude;
        this.spec = compileFilterSpec({ criteria, exclude });
        this.totalMatchedCount = 0;
        this.dirty = false;
    }

    matchesCriteria(line) {
        return this.spec.matchesCriteria(line);
    }

    matchesExclude(line) {
        return this.spec.matchesExclude(line);
    }

    addEntry() {
        this.totalMatchedCount += 1;
        this.dirty = true;
    }

    appendToEntry() {
        return false;
    }

    remapEntryId() {}

    reset() {
        if (this.totalMatchedCount !== 0) {
            this.totalMatchedCount = 0;
            this.dirty = true;
        }
    }
}

/**
 * Tracks exact persistent match counts across all built-in and custom filters on a
 * shared IncrementalLogReader + PapyrusEntryGrouper stream without buffering rendered text.
 */
class FilterCountTracker {
    constructor(options = {}) {
        this.reader = options.reader || new IncrementalLogReader({ chunkSize: options.chunkSize });
        this.grouper = options.grouper || new PapyrusEntryGrouper({ maxEntryLines: options.maxEntryLines });
        this.sinksByKey = new Map();
        this.logPath = "";
        this.logExists = false;
        this.dirty = false;
        if (Array.isArray(options.filters) && options.filters.length > 0) {
            this.setFilters(options.filters);
        }
    }

    _clearActiveEntryForSinkKey(sinkKey) {
        if (!this.grouper || !this.grouper.activeEntry) {
            return;
        }
        this.grouper.activeEntry.emittedToSessions.delete(sinkKey);
        this.grouper.activeEntry.excludedSessions.delete(sinkKey);
    }

    setFilters(filters = []) {
        const nextByKey = new Map();
        const normalized = [];
        for (const f of filters) {
            if (!f || !f.key) {
                continue;
            }
            const criteria = f.criteria || "";
            const exclude = f.exclude || "";
            if (!nextByKey.has(f.key)) {
                const def = { key: f.key, criteria, exclude };
                nextByKey.set(f.key, def);
                normalized.push(def);
            }
        }

        for (const [filterKey, existingSink] of this.sinksByKey.entries()) {
            if (!nextByKey.has(filterKey)) {
                this._clearActiveEntryForSinkKey(existingSink.key);
                this.sinksByKey.delete(filterKey);
                this.dirty = true;
            }
        }

        const needsCatchup = [];
        const rebuiltSinksByKey = new Map();
        for (const def of normalized) {
            const existing = this.sinksByKey.get(def.key);
            if (existing && existing.criteria === def.criteria && existing.exclude === def.exclude) {
                rebuiltSinksByKey.set(def.key, existing);
                continue;
            }
            if (existing) {
                this._clearActiveEntryForSinkKey(existing.key);
            }
            const sink = new CountOnlyFilterSink(def);
            rebuiltSinksByKey.set(def.key, sink);
            needsCatchup.push(sink);
            this.dirty = true;
        }
        this.sinksByKey = rebuiltSinksByKey;

        if (needsCatchup.length > 0 && this.logPath && this.logExists && this.reader.offset > 0) {
            const catchupReader = new IncrementalLogReader({ chunkSize: this.reader.chunkSize });
            const catchupGrouper = new PapyrusEntryGrouper({ maxEntryLines: this.grouper.maxEntryLines });
            let catchupResult;
            try {
                catchupResult = catchupReader.pollStream(this.logPath, {
                    maxOffset: this.reader.offset,
                    onLine: record => catchupGrouper.ingestLine(record, needsCatchup)
                });
            } catch (_) {
                catchupResult = { exists: false };
            }
            if (catchupResult && catchupResult.exists) {
                catchupGrouper.flushPending(needsCatchup);
                for (const sink of needsCatchup) {
                    this.grouper.adoptSessionState(sink, catchupGrouper);
                }
            }
        }
    }

    resetCounts() {
        for (const sink of this.sinksByKey.values()) {
            sink.reset();
        }
        this.dirty = true;
    }

    reset() {
        this.reader.reset();
        this.grouper.reset();
        this.resetCounts();
        this.logPath = "";
        this.logExists = false;
    }

    hasFilter(filterKey) {
        return this.sinksByKey.has(filterKey);
    }

    getCount(filterKey) {
        const sink = this.sinksByKey.get(filterKey);
        return sink ? sink.totalMatchedCount : 0;
    }

    getCounts() {
        const counts = {};
        for (const [filterKey, sink] of this.sinksByKey.entries()) {
            counts[filterKey] = sink.totalMatchedCount;
        }
        return counts;
    }

    _consumeDirty() {
        let changed = this.dirty;
        this.dirty = false;
        for (const sink of this.sinksByKey.values()) {
            if (sink.dirty) {
                changed = true;
                sink.dirty = false;
            }
        }
        return changed;
    }

    /**
     * Poll logPath incrementally, updating all tracked filter counts and any
     * open extraSessions (such as FilteredLogSession models) in a single pass.
     *
     * @param {string} logPath
     * @param {Iterable<FilteredLogSession>} [extraSessions]
     * @param {{ onPathChange?: () => void, onReset?: () => void }} [callbacks]
     * @returns {{ exists: boolean, isReset: boolean, pathChanged: boolean, lineCount: number, countsChanged: boolean }}
     */
    poll(logPath, extraSessions = [], callbacks = {}) {
        const pathChanged = this.logPath !== logPath;
        if (pathChanged) {
            this.logPath = logPath;
            this.logExists = false;
            this.reader.reset();
            this.grouper.reset();
            this.resetCounts();
            if (callbacks.onPathChange) {
                callbacks.onPathChange();
            }
        }

        const targets = [...this.sinksByKey.values(), ...extraSessions];
        const result = this.reader.pollStream(logPath, {
            onReset: () => {
                this.grouper.reset();
                this.resetCounts();
                if (callbacks.onReset) {
                    callbacks.onReset();
                }
            },
            onLine: record => {
                this.grouper.ingestLine(record, targets);
            }
        });

        if (!result.exists) {
            const wasExisting = this.logExists;
            this.logExists = false;
            if (wasExisting || result.isReset || pathChanged) {
                this.dirty = true;
            }
            return {
                exists: false,
                isReset: result.isReset,
                pathChanged,
                lineCount: 0,
                countsChanged: this._consumeDirty()
            };
        }

        this.grouper.flushPending(targets);
        const wasMissing = !this.logExists;
        this.logExists = true;
        if (wasMissing || result.isReset || pathChanged) {
            this.dirty = true;
        }

        return {
            exists: true,
            isReset: result.isReset,
            pathChanged,
            lineCount: result.lineCount,
            countsChanged: this._consumeDirty()
        };
    }
}

/**
 * Pure directional autoscroll pause detector.
 * Genuine upward user scrolling pauses immediately even inside short programmatic
 * reveal suppression windows, while normal downward growth or clear/shrink resets do not.
 *
 * @param {{
 *   currentLastVisibleLine: number,
 *   previousLastVisibleLine: number | null,
 *   docLastLine: number,
 *   now: number,
 *   suppressUntil: number
 * }} params
 * @returns {boolean}
 */
function evaluateScrollPause({
    currentLastVisibleLine,
    previousLastVisibleLine,
    docLastLine,
    now,
    suppressUntil
}) {
    if (previousLastVisibleLine !== null && previousLastVisibleLine !== undefined) {
        const docShrank = previousLastVisibleLine > docLastLine;
        if (
            !docShrank &&
            currentLastVisibleLine < previousLastVisibleLine &&
            currentLastVisibleLine < docLastLine
        ) {
            return true;
        }
    }
    if (now >= suppressUntil && currentLastVisibleLine < docLastLine - 3) {
        return true;
    }
    return false;
}

module.exports = {
    MAX_ENTRY_LINES,
    DEFAULT_MAX_DISPLAYED_ENTRIES,
    TIMESTAMP_HEADER_RE,
    extractTimestamp,
    expandPath,
    resolveDefaultLogDirectory,
    isPapyrusLogPath,
    formatHomeLogLabel,
    compileMatcher,
    compileFilterSpec,
    lineMatchesMarker,
    formatCompactCount,
    IncrementalLogReader,
    PapyrusEntryGrouper,
    FilteredLogSession,
    FilterCountTracker,
    evaluateScrollPause
};
