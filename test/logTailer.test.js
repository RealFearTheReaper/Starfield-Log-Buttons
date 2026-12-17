const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
    extractTimestamp,
    expandPath,
    resolveDefaultLogDirectory,
    compileMatcher,
    lineMatchesMarker,
    IncrementalLogReader,
    PapyrusEntryGrouper,
    FilteredLogSession,
    evaluateScrollPause
} = require("../lib/logTailer");

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "starfield-log-buttons-test-"));
}

test("IncrementalLogReader reads incrementally with exact 1-based sourceLine numbers", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const reader = new IncrementalLogReader();

        assert.deepEqual(reader.poll(logPath), {
            exists: false,
            isReset: false,
            lines: [],
            lineRecords: []
        });

        fs.writeFileSync(
            logPath,
            "[00:00:01] error: first\r\n[00:00:02] info: second\r\n",
            "utf8"
        );
        const first = reader.poll(logPath);
        assert.equal(first.exists, true);
        assert.equal(first.isReset, false);
        assert.deepEqual(first.lines, ["[00:00:01] error: first", "[00:00:02] info: second"]);
        assert.deepEqual(first.lineRecords, [
            { text: "[00:00:01] error: first", sourceLine: 1 },
            { text: "[00:00:02] info: second", sourceLine: 2 }
        ]);
        const offsetAfterFirst = reader.offset;
        assert.ok(offsetAfterFirst > 0);

        const idle = reader.poll(logPath);
        assert.deepEqual(idle, { exists: true, isReset: false, lines: [], lineRecords: [] });
        assert.equal(reader.offset, offsetAfterFirst);

        fs.appendFileSync(logPath, "[00:00:03] warning: third\r\n", "utf8");
        const second = reader.poll(logPath);
        assert.equal(second.exists, true);
        assert.equal(second.isReset, false);
        assert.deepEqual(second.lineRecords, [
            { text: "[00:00:03] warning: third", sourceLine: 3 }
        ]);
        assert.ok(reader.offset > offsetAfterFirst);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("IncrementalLogReader buffers mid-line partial flushes and split CRLF across chunks", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const reader = new IncrementalLogReader({ chunkSize: 5 });

        fs.writeFileSync(logPath, "[00:01:00] error: complete\r\n[00:01:01] error: part", "utf8");
        const r1 = reader.poll(logPath);
        assert.deepEqual(r1.lines, ["[00:01:00] error: complete"]);
        assert.equal(r1.lineRecords[0].sourceLine, 1);
        assert.equal(reader.remainder, "[00:01:01] error: part");

        fs.appendFileSync(logPath, "ial line finished\r\n", "utf8");
        const r2 = reader.poll(logPath);
        assert.equal(r2.isReset, false);
        assert.deepEqual(r2.lineRecords, [
            { text: "[00:01:01] error: partial line finished", sourceLine: 2 }
        ]);
        assert.equal(reader.remainder, "");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("IncrementalLogReader decodes multi-byte UTF-8 across chunk and poll boundaries cleanly", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const reader = new IncrementalLogReader({ chunkSize: 3 });
        const line1 = "[00:02:00] café 日本語 🚀 error: test";
        const line1Buf = Buffer.from(`${line1}\n`, "utf8");

        fs.writeFileSync(logPath, line1Buf);
        const r1 = reader.poll(logPath);
        assert.deepEqual(r1.lines, [line1]);
        assert.equal(r1.lines[0].includes("\uFFFD"), false);

        const rocket = Buffer.from("🚀", "utf8");
        assert.equal(rocket.length, 4);
        fs.appendFileSync(
            logPath,
            Buffer.concat([Buffer.from("[00:02:01] "), rocket.subarray(0, 2)])
        );
        const r2 = reader.poll(logPath);
        assert.deepEqual(r2.lines, []);

        fs.appendFileSync(
            logPath,
            Buffer.concat([rocket.subarray(2), Buffer.from(" done\n", "utf8")])
        );
        const r3 = reader.poll(logPath);
        assert.deepEqual(r3.lines, ["[00:02:01] 🚀 done"]);
        assert.equal(r3.lineRecords[0].sourceLine, 2);
        assert.equal(r3.lines[0].includes("\uFFFD"), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("IncrementalLogReader resets sourceLine on truncation, header replacement, and ENOENT recreation", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const reader = new IncrementalLogReader();

        fs.writeFileSync(logPath, "[00:00:01] start\n", "utf8");
        assert.equal(reader.poll(logPath).isReset, false);

        const filler = "[00:00:02] " + "x".repeat(200) + "\n";
        fs.appendFileSync(logPath, filler, "utf8");
        const grown = reader.poll(logPath);
        assert.equal(grown.isReset, false);
        assert.equal(grown.lineRecords[0].sourceLine, 2);

        fs.writeFileSync(logPath, "[00:00:01] restarted\n", "utf8");
        const truncated = reader.poll(logPath);
        assert.equal(truncated.isReset, true);
        assert.deepEqual(truncated.lineRecords, [{ text: "[00:00:01] restarted", sourceLine: 1 }]);

        fs.writeFileSync(logPath, "[99:99:99] brand new session log line\n", "utf8");
        const replaced = reader.poll(logPath);
        assert.equal(replaced.isReset, true);
        assert.deepEqual(replaced.lineRecords, [
            { text: "[99:99:99] brand new session log line", sourceLine: 1 }
        ]);

        fs.unlinkSync(logPath);
        const missing = reader.poll(logPath);
        assert.equal(missing.exists, false);
        assert.equal(missing.isReset, true);

        fs.writeFileSync(logPath, "[00:00:05] recreated\n", "utf8");
        const recreated = reader.poll(logPath);
        assert.equal(recreated.exists, true);
        assert.equal(recreated.isReset, true);
        assert.deepEqual(recreated.lineRecords, [{ text: "[00:00:05] recreated", sourceLine: 1 }]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("PapyrusEntryGrouper attaches stack traces when matching header or stack frame only", () => {
    const grouper = new PapyrusEntryGrouper();
    const errorSession = new FilteredLogSession({
        key: "builtin:error",
        label: "Error",
        criteria: "error:"
    });
    const modSession = new FilteredLogSession({
        key: "custom:ds",
        label: "DarkStar",
        criteria: "LogHandler.psc"
    });
    const sessions = [errorSession, modSession];

    const records = [
        { text: "[20:10:36] error: Cannot concatenate non-strings", sourceLine: 10 },
        { text: "stack:", sourceLine: 11 },
        {
            text: '\t<unknown self>.darkstar:tgo:master:loghandler._Log() - "LogHandler.psc" Line 11',
            sourceLine: 12
        },
        {
            text: '\t[alias PlayerRef1 on quest rays_PlayerTracking (FE0469E8)].rays_Better:PlayerTracking_1.OnPlayerLoadGame() - "PlayerTracking_1.psc" Line 15',
            sourceLine: 13
        },
        { text: "[20:10:37] info: unrelated", sourceLine: 14 }
    ];

    for (const rec of records) {
        grouper.ingestLine(rec, sessions);
    }
    grouper.flushPending(sessions);

    const errorText = errorSession.render();
    assert.ok(errorText.includes("[20:10:36] error: Cannot concatenate non-strings"));
    assert.ok(errorText.includes("stack:"));
    assert.ok(errorText.includes('"LogHandler.psc" Line 11'));
    assert.ok(errorText.includes('"PlayerTracking_1.psc" Line 15'));
    assert.equal(errorText.includes("unrelated"), false);
    assert.equal(errorSession.lineMap.get(0).sourceLine, 10);

    const modText = modSession.render();
    assert.ok(modText.includes("[20:10:36] error: Cannot concatenate non-strings"));
    assert.ok(modText.includes('"LogHandler.psc" Line 11'));
    assert.equal(modSession.lineMap.get(0).sourceLine, 10);
});

test("PapyrusEntryGrouper handles cross-poll continuation frames for emitted and unemitted sessions", () => {
    const grouper = new PapyrusEntryGrouper();
    const errorSession = new FilteredLogSession({
        key: "builtin:error",
        label: "Error",
        criteria: "error:"
    });
    const modSession = new FilteredLogSession({
        key: "custom:fe",
        label: "FE0469E8",
        criteria: "FE0469E8"
    });
    const sessions = [errorSession, modSession];

    // Poll 1: header + stack: arrive first
    grouper.ingestLine(
        { text: "[20:10:36] error: Cannot concatenate non-strings", sourceLine: 5 },
        sessions
    );
    grouper.ingestLine({ text: "stack:", sourceLine: 6 }, sessions);
    grouper.flushPending(sessions);

    assert.equal(errorSession.getActiveEntryCount(), 1);
    assert.equal(modSession.getActiveEntryCount(), 0);

    // Poll 2: stack frame containing FE0469E8 arrives
    grouper.ingestLine(
        {
            text: '\t[alias PlayerRef1 (FE0469E8)].MyMod.OnInit() - "MyMod.psc" Line 42',
            sourceLine: 7
        },
        sessions
    );
    grouper.flushPending(sessions);

    const errOut = errorSession.render();
    assert.ok(errOut.includes('"MyMod.psc" Line 42'));

    assert.equal(modSession.getActiveEntryCount(), 1);
    const modOut = modSession.render();
    assert.ok(modOut.startsWith("[20:10:36] error: Cannot concatenate non-strings\nstack:\n"));
    assert.ok(modOut.includes('"MyMod.psc" Line 42'));
    assert.equal(modSession.lineMap.get(0).sourceLine, 5);
});

test("PapyrusEntryGrouper enforces 256-line entry cap and adopts late-joining sessions cleanly", () => {
    const grouper = new PapyrusEntryGrouper({ maxEntryLines: 3 });
    const session = new FilteredLogSession({
        key: "custom:hit",
        label: "Hit",
        criteria: "MATCH"
    });

    grouper.ingestLine({ text: "[00:00:01] header MATCH", sourceLine: 1 }, [session]);
    grouper.ingestLine({ text: "cont 1", sourceLine: 2 }, [session]);
    grouper.ingestLine({ text: "cont 2", sourceLine: 3 }, [session]);
    grouper.ingestLine({ text: "overflow MATCH", sourceLine: 4 }, [session]);
    grouper.flushPending([session]);

    assert.equal(session.getActiveEntryCount(), 2);
    const rendered = session.render();
    assert.ok(rendered.includes("cont 2"));
    assert.ok(rendered.includes("overflow MATCH"));
    assert.equal(session.lineMap.has(0), true);
    assert.equal(session.lineMap.has(3), false);

    // Late join adoption test
    const sharedGrouper = new PapyrusEntryGrouper();
    const firstTab = new FilteredLogSession({ key: "builtin:error", label: "Error", criteria: "error:" });
    sharedGrouper.ingestLine({ text: "[01:00:00] error: open entry", sourceLine: 10 }, [firstTab]);
    sharedGrouper.flushPending([firstTab]);

    const lateTab = new FilteredLogSession({ key: "custom:err", label: "Err", criteria: "error:" });
    const catchupGrouper = new PapyrusEntryGrouper();
    catchupGrouper.ingestLine({ text: "[01:00:00] error: open entry", sourceLine: 10 }, [lateTab]);
    catchupGrouper.flushPending([lateTab]);

    sharedGrouper.adoptSessionState(lateTab, catchupGrouper);
    sharedGrouper.ingestLine({ text: "stack:\n", sourceLine: 11 }, [firstTab, lateTab]);
    sharedGrouper.flushPending([firstTab, lateTab]);

    assert.equal(lateTab.getActiveEntryCount(), 1);
    assert.ok(lateTab.render().includes("stack:"));
});

test("compileMatcher and lineMatchesMarker handle literals, stateless /regex/flags, fallback, and exclude", () => {
    // Literal special characters do not misfire as regex
    assert.equal(lineMatchesMarker("[00:00:01] [DS.QC] | --= ! ready", "[DS.QC] | --= !"), true);
    assert.equal(lineMatchesMarker("[00:00:01] ERROR: boom", "error:"), true);
    assert.equal(lineMatchesMarker("[00:00:01] Warning: heads up", "WARNING"), true);
    assert.equal(lineMatchesMarker("", "error:"), false);
    assert.equal(lineMatchesMarker("", ""), true);

    // /regex/gi must not suffer stateful lastIndex alternation bugs
    const reMatcher = compileMatcher("/error|exception/gi");
    assert.equal(reMatcher.isRegex, true);
    assert.equal(reMatcher.test("first ERROR line"), true);
    assert.equal(reMatcher.test("second Exception line"), true);
    assert.equal(reMatcher.test("third error line"), true);

    // Invalid regex falls back safely to literal substring
    const badRegex = compileMatcher("/[unclosed(/i");
    assert.equal(badRegex.isRegex, false);
    assert.equal(badRegex.regexFallback, true);
    assert.equal(badRegex.test("contains /[unclosed(/i literally"), true);

    // Exclude filtering across multi-line entries
    const grouper = new PapyrusEntryGrouper();
    const filtered = new FilteredLogSession({
        key: "custom:clean",
        label: "CleanErrors",
        criteria: "error:",
        exclude: "/Cannot open store|HarmlessNoise/i"
    });
    grouper.ingestLine({ text: "[00:00:01] error: Cannot open store for class Foo", sourceLine: 1 }, [filtered]);
    grouper.ingestLine({ text: "[00:00:02] error: Real bug", sourceLine: 2 }, [filtered]);
    grouper.ingestLine({ text: "\tHarmlessNoise()", sourceLine: 3 }, [filtered]);
    grouper.ingestLine({ text: "[00:00:03] error: Keep this one", sourceLine: 4 }, [filtered]);
    grouper.flushPending([filtered]);

    assert.equal(filtered.getActiveEntryCount(), 1);
    assert.ok(filtered.render().includes("Keep this one"));
});

test("FilteredLogSession enforces maxDisplayedEntries ring buffer and preserves accurate lineMap", () => {
    const capped = new FilteredLogSession({
        key: "builtin:error",
        label: "Error",
        criteria: "error:",
        maxDisplayedEntries: 2
    });

    capped.addEntry({ entryId: 1, sourceLine: 10, timestamp: "[00:00:01]", lines: ["[00:00:01] error: one"] });
    capped.addEntry({ entryId: 2, sourceLine: 20, timestamp: "[00:00:02]", lines: ["[00:00:02] error: two"] });
    capped.addEntry({
        entryId: 3,
        sourceLine: 30,
        timestamp: "[00:00:03]",
        lines: ["[00:00:03] error: three", "stack:"]
    });

    assert.equal(capped.totalMatchedCount, 3);
    assert.equal(capped.trimmedCount, 1);
    assert.equal(capped.getActiveEntryCount(), 2);

    const rendered = capped.render();
    assert.ok(
        rendered.startsWith(
            "# Showing latest 2 matched entries (0 = unlimited in starfieldLogButtons.maxDisplayedEntries)\n"
        )
    );
    assert.equal(rendered.includes("error: one"), false);
    assert.equal(capped.lineMap.get(1).sourceLine, 20);
    assert.equal(capped.lineMap.get(2).sourceLine, 30);

    // Unlimited (0) never trims
    const unlimited = new FilteredLogSession({
        key: "builtin:error",
        label: "Error",
        criteria: "error:",
        maxDisplayedEntries: 0
    });
    for (let i = 1; i <= 5; i++) {
        unlimited.addEntry({
            entryId: i,
            sourceLine: i,
            timestamp: `[00:00:0${i}]`,
            lines: [`[00:00:0${i}] error: ${i}`]
        });
    }
    assert.equal(unlimited.trimmedCount, 0);
    assert.equal(unlimited.getActiveEntryCount(), 5);
});

test("evaluateScrollPause detects genuine upward scroll immediately even inside suppression window", () => {
    // Upward scroll during suppression window -> pause immediately
    assert.equal(
        evaluateScrollPause({
            currentLastVisibleLine: 45,
            previousLastVisibleLine: 60,
            docLastLine: 100,
            now: 1050,
            suppressUntil: 1120
        }),
        true
    );

    // Programmatic downward scroll inside suppression window -> do NOT pause
    assert.equal(
        evaluateScrollPause({
            currentLastVisibleLine: 95,
            previousLastVisibleLine: 60,
            docLastLine: 100,
            now: 1050,
            suppressUntil: 1120
        }),
        false
    );

    // Document shrank (cleared/reset) -> do NOT pause
    assert.equal(
        evaluateScrollPause({
            currentLastVisibleLine: 5,
            previousLastVisibleLine: 100,
            docLastLine: 5,
            now: 1050,
            suppressUntil: 1120
        }),
        false
    );

    // Scrolled away from bottom after suppression expired -> pause
    assert.equal(
        evaluateScrollPause({
            currentLastVisibleLine: 80,
            previousLastVisibleLine: 80,
            docLastLine: 100,
            now: 1200,
            suppressUntil: 1120
        }),
        true
    );
});

test("expandPath normalizes Windows and POSIX paths cleanly across host OSes", () => {
    const winHome = "D:\\Profiles\\Player";
    const winEnv = {
        USERPROFILE: winHome,
        USERNAME: "Player",
        CUSTOM_LOGS: "E:\\StarfieldLogs"
    };

    assert.equal(
        expandPath('  "%USERPROFILE%\\Documents\\My Games\\Starfield\\Logs\\Script"  ', winEnv, winHome),
        "D:\\Profiles\\Player\\Documents\\My Games\\Starfield\\Logs\\Script"
    );
    assert.equal(
        expandPath("'%USER%\\Logs'", winEnv, winHome),
        "D:\\Profiles\\Player\\Logs"
    );
    assert.equal(
        expandPath("%CUSTOM_LOGS%\\%USERNAME%", winEnv, winHome),
        "E:\\StarfieldLogs\\Player"
    );
    assert.equal(
        expandPath("~/Documents/Starfield", winEnv, winHome),
        "D:\\Profiles\\Player\\Documents\\Starfield"
    );

    const posixHome = "/home/player";
    const posixEnv = { HOME: posixHome };
    assert.equal(
        expandPath("~/Documents/Starfield", posixEnv, posixHome),
        "/home/player/Documents/Starfield"
    );
    assert.equal(
        expandPath('"/mnt/logs/Script/"', posixEnv, posixHome),
        "/mnt/logs/Script/"
    );
    assert.equal(expandPath("   ", winEnv, winHome), "");
});

test("resolveDefaultLogDirectory supports Windows OneDrive and Linux Steam/Proton compatdata/1716740", () => {
    const winHome = "D:\\Profiles\\Player";
    const suffix = path.win32.join("Documents", "My Games", "Starfield", "Logs", "Script");
    const std = path.win32.join(winHome, suffix);
    const odConsumer = path.win32.join("D:\\ODConsumer", suffix);
    const odGeneric = path.win32.join("D:\\ODGeneric", suffix);
    const odHome = path.win32.join(winHome, "OneDrive", suffix);

    const winEnv = {
        OneDriveConsumer: "D:\\ODConsumer",
        OneDrive: "D:\\ODGeneric"
    };

    assert.equal(resolveDefaultLogDirectory(p => p === std, winEnv, winHome, "win32"), std);
    assert.equal(resolveDefaultLogDirectory(p => p === odConsumer, winEnv, winHome, "win32"), odConsumer);
    assert.equal(resolveDefaultLogDirectory(p => p === odGeneric, winEnv, winHome, "win32"), odGeneric);
    assert.equal(resolveDefaultLogDirectory(p => p === odHome, winEnv, winHome, "win32"), odHome);
    assert.equal(resolveDefaultLogDirectory(() => false, winEnv, winHome, "win32"), std);

    const linuxHome = "/home/steamdeck";
    const protonLocal =
        "/home/steamdeck/.local/share/Steam/steamapps/compatdata/1716740/pfx/drive_c/users/steamuser/Documents/My Games/Starfield/Logs/Script";
    const protonFlatpak =
        "/home/steamdeck/.var/app/com.valvesoftware.Steam/.local/share/Steam/steamapps/compatdata/1716740/pfx/drive_c/users/steamuser/Documents/My Games/Starfield/Logs/Script";
    const compatCustom =
        "/mnt/games/SteamLibrary/steamapps/compatdata/1716740/pfx/drive_c/users/steamuser/Documents/My Games/Starfield/Logs/Script";

    assert.equal(
        resolveDefaultLogDirectory(p => p === protonLocal, {}, linuxHome, "linux"),
        protonLocal
    );
    assert.equal(
        resolveDefaultLogDirectory(p => p === protonFlatpak, {}, linuxHome, "linux"),
        protonFlatpak
    );
    assert.equal(
        resolveDefaultLogDirectory(
            p => p === compatCustom,
            { STEAM_COMPAT_DATA_PATH: "/mnt/games/SteamLibrary/steamapps/compatdata/1716740" },
            linuxHome,
            "linux"
        ),
        compatCustom
    );
});

test("extractTimestamp parses standard and date-prefixed Papyrus timestamps", () => {
    const basic = extractTimestamp("[20:10:36] error: test");
    assert.deepEqual(basic, {
        timestamp: "20:10:36",
        bracketed: "[20:10:36]",
        startCol: 0,
        endCol: 10
    });

    const dated = extractTimestamp("  [12/17/2026 - 09:15:02.123 PM] warning: slow");
    assert.equal(dated.timestamp, "12/17/2026 - 09:15:02.123 PM");
    assert.equal(extractTimestamp("stack:"), null);
});

test("IncrementalLogReader.pollStream respects maxOffset and resets cleanly across chunks", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const line1 = "[00:00:01] error: line one\n";
        const line2 = "[00:00:02] error: line two\n";
        const line3 = "[00:00:03] error: line three\n";
        fs.writeFileSync(logPath, line1 + line2 + line3, "utf8");

        const reader = new IncrementalLogReader({ chunkSize: 10 });
        const seen = [];
        const maxOffset = Buffer.byteLength(line1 + line2, "utf8");
        const res = reader.pollStream(logPath, {
            maxOffset,
            onLine: rec => seen.push(rec)
        });

        assert.equal(res.exists, true);
        assert.equal(res.isReset, false);
        assert.equal(res.lineCount, 2);
        assert.deepEqual(seen, [
            { text: "[00:00:01] error: line one", sourceLine: 1 },
            { text: "[00:00:02] error: line two", sourceLine: 2 }
        ]);
        assert.equal(reader.offset, maxOffset);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("PapyrusEntryGrouper handles pre-timestamp standalone lines and cross-poll exclude suppression", () => {
    const grouper = new PapyrusEntryGrouper();
    const session = new FilteredLogSession({
        key: "custom:noise",
        label: "Filtered",
        criteria: "error:",
        exclude: "SuppressFrame"
    });

    // Pre-timestamp standalone line matches criteria cleanly
    grouper.ingestLine({ text: "error: pre-timestamp diagnostic", sourceLine: 1 }, [session]);
    // Multi-line entry starts with header matching criteria in poll 1
    grouper.ingestLine({ text: "[00:00:01] error: first frame ok", sourceLine: 2 }, [session]);
    grouper.flushPending([session]);
    assert.equal(session.getActiveEntryCount(), 2);

    // Poll 2 brings an excluded frame on the already-emitted entry -> suppressed from appending
    grouper.ingestLine({ text: "\tSuppressFrame() - \"Noise.psc\" Line 9", sourceLine: 3 }, [session]);
    grouper.ingestLine({ text: "\tAfterExcludedFrame() - \"Other.psc\" Line 12", sourceLine: 4 }, [session]);
    grouper.flushPending([session]);

    const out = session.render();
    assert.ok(out.includes("pre-timestamp diagnostic"));
    assert.ok(out.includes("first frame ok"));
    assert.equal(out.includes("SuppressFrame"), false);
    assert.equal(out.includes("AfterExcludedFrame"), false);
});

test("package.json and starfield-papyrus-log TextMate grammar are valid", () => {
    const pkg = JSON.parse(
        fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")
    );
    assert.equal(pkg.version, "1.3.0");
    assert.equal(pkg.author, "FearTheReaper");
    assert.ok(pkg.contributes.languages.some(l => l.id === "starfield-papyrus-log"));
    assert.ok(pkg.contributes.grammars.some(g => g.language === "starfield-papyrus-log"));
    assert.ok(Array.isArray(pkg.contributes.menus["editor/title"]));

    const grammar = JSON.parse(
        fs.readFileSync(
            path.join(__dirname, "..", "syntaxes", "starfield-papyrus-log.tmLanguage.json"),
            "utf8"
        )
    );
    assert.equal(grammar.scopeName, "source.starfield-papyrus-log");
    assert.ok(Array.isArray(grammar.patterns) && grammar.patterns.length >= 7);
    for (const pattern of grammar.patterns) {
        assert.equal(typeof pattern.match, "string");
        const jsPattern = pattern.match.startsWith("(?i)") ? pattern.match.slice(4) : pattern.match;
        assert.doesNotThrow(() => new RegExp(jsPattern));
    }
});
