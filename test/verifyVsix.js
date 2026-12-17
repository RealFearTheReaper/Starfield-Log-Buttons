const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function listZipEntries(zipPath) {
    const buf = fs.readFileSync(zipPath);
    const eocdSig = 0x06054b50;
    let eocdOffset = -1;
    const minOffset = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOffset; i--) {
        if (buf.readUInt32LE(i) === eocdSig) {
            eocdOffset = i;
            break;
        }
    }
    assert.notEqual(eocdOffset, -1, `Could not find ZIP End of Central Directory in ${zipPath}`);

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    assert.ok(cdOffset + cdSize <= buf.length, "ZIP Central Directory exceeds file bounds");

    const entries = [];
    let pos = cdOffset;
    const cdSig = 0x02014b50;
    for (let i = 0; i < totalEntries; i++) {
        assert.equal(buf.readUInt32LE(pos), cdSig, `Invalid central directory signature at ${pos}`);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const nameStart = pos + 46;
        const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
        entries.push(name);
        pos = nameStart + nameLen + extraLen + commentLen;
    }
    return entries;
}

function findVsixPath() {
    const arg = process.argv.find(a => a.startsWith("--vsix="));
    if (arg) {
        return path.resolve(arg.slice("--vsix=".length));
    }
    const root = path.resolve(__dirname, "..");
    const candidates = fs
        .readdirSync(root)
        .filter(name => /^starfield-log-buttons-.*\.vsix$/i.test(name))
        .sort();
    assert.ok(candidates.length > 0, `No starfield-log-buttons-*.vsix found in ${root}`);
    return path.join(root, candidates[candidates.length - 1]);
}

const vsixPath = findVsixPath();
const entries = listZipEntries(vsixPath);

console.log(`Verified VSIX: ${path.basename(vsixPath)} (${entries.length} entries)`);
for (const entry of entries) {
    console.log(`  - ${entry}`);
}

const required = [
    "extension/extension.js",
    "extension/lib/logTailer.js",
    "extension/syntaxes/starfield-papyrus-log.tmLanguage.json",
    "extension/package.json"
];
for (const req of required) {
    assert.ok(entries.includes(req), `Missing required VSIX entry: ${req}`);
}

const forbiddenPrefixes = [
    "extension/test/",
    "extension/.github/",
    "extension/node_modules/"
];
const forbiddenExact = new Set([
    "extension/AGENTS.md",
    "extension/DESIGN.md"
]);

for (const entry of entries) {
    for (const prefix of forbiddenPrefixes) {
        assert.equal(entry.startsWith(prefix), false, `Forbidden prefix in VSIX: ${entry}`);
    }
    assert.equal(forbiddenExact.has(entry), false, `Forbidden file in VSIX: ${entry}`);
    assert.equal(entry.toLowerCase().endsWith(".vsix"), false, `Nested VSIX in archive: ${entry}`);
}

console.log("[PASS] VSIX archive contents verified cleanly.");
