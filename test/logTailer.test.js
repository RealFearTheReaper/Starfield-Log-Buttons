const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
    extractTimestamp,
    expandPath,
    resolveDefaultLogDirectory,
    isPapyrusLogPath,
    formatHomeLogLabel,
    compileMatcher,
    lineMatchesMarker,
    formatCompactCount,
    IncrementalLogReader,
    PapyrusEntryGrouper,
    FilteredLogSession,
    FilterCountTracker,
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

test("compileMatcher supports multi-term comma/pipe plain matching while preserving literal and regex modes", () => {
    const commaMatcher = compileMatcher("DSQT, DSQ");
    assert.equal(commaMatcher.isRegex, false);
    assert.equal(commaMatcher.isMultiTerm, true);
    assert.equal(commaMatcher.test("[00:00:01] dsqt initialized"), true);
    assert.equal(commaMatcher.test("[00:00:02] loading DSQ module"), true);
    assert.equal(commaMatcher.test("[00:00:03] unrelated info"), false);

    const pipeMatcher = compileMatcher("DSQT|DSQ");
    assert.equal(pipeMatcher.isRegex, false);
    assert.equal(pipeMatcher.isMultiTerm, true);
    assert.equal(pipeMatcher.test("[00:00:01] DSQT ready"), true);
    assert.equal(pipeMatcher.test("[00:00:02] dsq ready"), true);
    assert.equal(pipeMatcher.test("[00:00:03] nothing here"), false);

    const literalBracket = compileMatcher("[DS.TGO]");
    assert.equal(literalBracket.isRegex, false);
    assert.equal(literalBracket.isMultiTerm, false);
    assert.equal(literalBracket.test("[00:00:01] [DS.TGO] spawned"), true);
    assert.equal(literalBracket.test("[00:00:01] DSxTGO spawned"), false);

    const regexPipe = compileMatcher("/DSQT|DSQ/i");
    assert.equal(regexPipe.isRegex, true);
    assert.equal(regexPipe.isMultiTerm, false);
    assert.equal(regexPipe.test("[00:00:01] dsqt match"), true);
    assert.equal(regexPipe.test("[00:00:02] other"), false);

    const sparseTerms = compileMatcher("DSQT, , DSQ | ");
    assert.equal(sparseTerms.isMultiTerm, true);
    assert.equal(sparseTerms.test("contains dsq"), true);
    assert.equal(sparseTerms.test("contains other"), false);

    const onlySeparators = compileMatcher(" , | ");
    assert.equal(onlySeparators.isMultiTerm, false);
    assert.equal(onlySeparators.test("normal log line"), false);
    assert.equal(onlySeparators.test("has  , |  literally"), true);
});

test("formatCompactCount formats counts compactly across units without rounding drift", () => {
    assert.equal(formatCompactCount(0), "0");
    assert.equal(formatCompactCount(42), "42");
    assert.equal(formatCompactCount(999), "999");
    assert.equal(formatCompactCount(1000), "1k");
    assert.equal(formatCompactCount(4906), "4.9k");
    assert.equal(formatCompactCount(12500), "12.5k");
    assert.equal(formatCompactCount(999999), "999.9k");
    assert.equal(formatCompactCount(1000000), "1M");
    assert.equal(formatCompactCount(1250000), "1.2M");
    assert.equal(formatCompactCount(-5), "0");
    assert.equal(formatCompactCount(Number.NaN), "0");
});

test("FilterCountTracker tracks initial, incremental, multi-line, excluded, rotated, and dynamic filter counts", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const tracker = new FilterCountTracker({
            filters: [
                { key: "builtin:error", criteria: "error:" },
                { key: "builtin:warning", criteria: "warning" },
                { key: "custom:ds", criteria: "DSQT, DarkStar", exclude: "HarmlessNoise" }
            ]
        });

        const missing = tracker.poll(logPath);
        assert.equal(missing.exists, false);
        assert.equal(tracker.logExists, false);
        assert.equal(tracker.getCount("builtin:error"), 0);

        fs.writeFileSync(
            logPath,
            [
                "[00:00:01] error: DSQT failed",
                "stack:",
                '\t[None].DarkStar.Run() - "DarkStar.psc" Line 10',
                "[00:00:02] error: HarmlessNoise ignore me",
                "[00:00:03] warning: slow script",
                "stack:",
                '\t[None].DSQT_Helper.Tick() - "DSQT_Helper.psc" Line 4'
            ].join("\n") + "\n",
            "utf8"
        );

        const initial = tracker.poll(logPath);
        assert.equal(initial.exists, true);
        assert.equal(initial.countsChanged, true);
        assert.equal(tracker.getCount("builtin:error"), 2);
        assert.equal(tracker.getCount("builtin:warning"), 1);
        assert.equal(tracker.getCount("custom:ds"), 2);

        // Appending a frame containing an excluded token to an open active entry won't double-count,
        // and appending a new matching entry increments counts accurately.
        fs.appendFileSync(
            logPath,
            [
                "[00:00:04] info: DarkStar started",
                "[00:00:05] error: late failure"
            ].join("\n") + "\n",
            "utf8"
        );
        const appended = tracker.poll(logPath);
        assert.equal(appended.isReset, false);
        assert.equal(appended.countsChanged, true);
        assert.equal(tracker.getCount("builtin:error"), 3);
        assert.equal(tracker.getCount("builtin:warning"), 1);
        assert.equal(tracker.getCount("custom:ds"), 3);

        // Adding a new filter dynamically catches up to current offset and continues tracking cross-poll continuations
        tracker.setFilters([
            { key: "builtin:error", criteria: "error:" },
            { key: "custom:ds", criteria: "DSQT, DarkStar", exclude: "HarmlessNoise" },
            { key: "custom:late", criteria: "late failure" }
        ]);
        assert.equal(tracker.hasFilter("builtin:warning"), false);
        assert.equal(tracker.getCount("custom:late"), 1);

        // Rotation / truncation resets counts
        fs.writeFileSync(logPath, "[00:00:01] error: fresh session\n", "utf8");
        const rotated = tracker.poll(logPath);
        assert.equal(rotated.isReset, true);
        assert.equal(tracker.getCount("builtin:error"), 1);
        assert.equal(tracker.getCount("custom:ds"), 0);
        assert.equal(tracker.getCount("custom:late"), 0);

        // Unlink resets counts and marks log missing
        fs.unlinkSync(logPath);
        const unlinked = tracker.poll(logPath);
        assert.equal(unlinked.exists, false);
        assert.equal(unlinked.isReset, true);
        assert.equal(tracker.getCount("builtin:error"), 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("FilterCountTracker shares reader and grouper stream cleanly with FilteredLogSession", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "Papyrus.0.log");
    try {
        const reader = new IncrementalLogReader();
        const grouper = new PapyrusEntryGrouper();
        const tracker = new FilterCountTracker({
            reader,
            grouper,
            filters: [{ key: "builtin:error", criteria: "error:" }]
        });
        const openSession = new FilteredLogSession({
            key: "builtin:error",
            label: "Error",
            criteria: "error:"
        });

        fs.writeFileSync(
            logPath,
            "[00:00:01] error: first\nstack:\n\tframe1()\n",
            "utf8"
        );
        tracker.poll(logPath, [openSession]);
        assert.equal(tracker.getCount("builtin:error"), 1);
        assert.equal(openSession.totalMatchedCount, 1);

        fs.appendFileSync(logPath, "\tframe2()\n[00:00:02] error: second\n", "utf8");
        tracker.poll(logPath, [openSession]);
        assert.equal(tracker.getCount("builtin:error"), 2);
        assert.equal(openSession.totalMatchedCount, 2);
        assert.ok(openSession.render().includes("frame2()"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("isPapyrusLogPath matches rotated Papyrus logs across OSes and rejects virtual or unrelated paths", () => {
    assert.equal(isPapyrusLogPath("Papyrus.0.log"), true);
    assert.equal(isPapyrusLogPath("Papyrus.1.log"), true);
    assert.equal(isPapyrusLogPath("Papyrus.2.log"), true);
    assert.equal(isPapyrusLogPath("Papyrus.3.log"), true);
    assert.equal(isPapyrusLogPath("Papyrus.log"), true);
    assert.equal(isPapyrusLogPath("C:\\Users\\Player\\Documents\\My Games\\Starfield\\Logs\\Script\\papyrus.1.log"), true);
    assert.equal(isPapyrusLogPath("/home/player/Logs/Script/Papyrus.2.log"), true);

    assert.equal(isPapyrusLogPath("starfield-log:/Papyrus - Error.log"), false);
    assert.equal(isPapyrusLogPath("starfield-log:/Papyrus.0.log"), false);
    assert.equal(isPapyrusLogPath("untitled:Papyrus.1.log"), false);
    assert.equal(isPapyrusLogPath("Papyrus - Error.log"), false);
    assert.equal(isPapyrusLogPath("Papyrus.txt"), false);
    assert.equal(isPapyrusLogPath("sfse.log"), false);
    assert.equal(isPapyrusLogPath(""), false);
    assert.equal(isPapyrusLogPath(null), false);
});

test("formatHomeLogLabel returns default label for Papyrus.0.log and rotated stem for .1-.3", () => {
    assert.equal(formatHomeLogLabel("Papyrus.0.log"), "📜 Log");
    assert.equal(formatHomeLogLabel("C:\\Logs\\Script\\papyrus.0.log"), "📜 Log");
    assert.equal(formatHomeLogLabel("/home/player/Script/Papyrus.0.log"), "📜 Log");
    assert.equal(formatHomeLogLabel(""), "📜 Log");
    assert.equal(formatHomeLogLabel(null), "📜 Log");

    assert.equal(formatHomeLogLabel("C:\\Logs\\Script\\Papyrus.1.log"), "📜 Papyrus.1");
    assert.equal(formatHomeLogLabel("/home/player/Script/Papyrus.2.log"), "📜 Papyrus.2");
    assert.equal(formatHomeLogLabel("Papyrus.3.log"), "📜 Papyrus.3");
    assert.equal(formatHomeLogLabel("Papyrus.log"), "📜 Papyrus");
});

test("package.json and starfield-papyrus-log TextMate grammar are valid", () => {
    const pkg = JSON.parse(
        fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")
    );
    assert.equal(pkg.version, "1.4.2");
    assert.equal(pkg.author, "FearTheReaper");
    assert.equal(pkg.contributes.commands.length, 23);
    assert.ok(
        pkg.contributes.commands.some(c => c.command === "starfieldLogButtons.selectLogFile")
    );
    assert.ok(pkg.contributes.languages.some(l => l.id === "starfield-papyrus-log"));
    assert.ok(pkg.contributes.grammars.some(g => g.language === "starfield-papyrus-log"));
    assert.ok(
        pkg.contributes.viewsContainers.activitybar.some(
            c => c.id === "starfieldLogs" && c.icon === "$(filter)"
        )
    );
    assert.ok(
        pkg.contributes.views.starfieldLogs.some(
            v => v.id === "starfieldLogButtons.filtersView"
        )
    );
    assert.equal(
        pkg.contributes.configuration.properties["starfieldLogButtons.customFilters"].items
            .properties.pinned.type,
        "boolean"
    );

    const editorTitle = pkg.contributes.menus["editor/title"];
    assert.ok(Array.isArray(editorTitle));
    assert.ok(editorTitle.some(m => m.command === "starfieldLogButtons.pauseAutoscroll"));
    assert.ok(editorTitle.some(m => m.command === "starfieldLogButtons.resumeAutoscroll"));
    assert.ok(editorTitle.some(m => m.command === "starfieldLogButtons.reloadAllViews"));

    const editorContext = pkg.contributes.menus["editor/context"];
    assert.ok(Array.isArray(editorContext));
    assert.ok(editorContext.some(m => m.command === "starfieldLogButtons.filterBySelection"));

    assert.ok(Array.isArray(pkg.contributes.menus["view/title"]));
    assert.ok(Array.isArray(pkg.contributes.menus["view/item/context"]));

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
