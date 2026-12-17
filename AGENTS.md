# AGENTS.md

Engineering guidelines for contributors working on `Starfield-Log-Buttons`.

## Architecture

- `extension.js`: VS Code host integration (`TextDocumentContentProvider`, `DocumentLinkProvider`, `Starfield Logs` sidebar `TreeDataProvider`, `createQuickPick` filter manager, `filterBySelection`, `tabGroups` orphan cleanup, `starfieldLogButtons.isLive` context key, viewport-scoped timestamp decorations, status-bar items, editor/title toolbar actions, configuration sync, and >50 MB `vscode.open` fallback).
- `lib/logTailer.js`: Zero-dependency Node core module containing `IncrementalLogReader`, `PapyrusEntryGrouper`, `FilteredLogSession`, `FilterCountTracker`, `formatCompactCount`, filter compilation (`compileMatcher` with multi-term `,`/`|` plain matching, `compileFilterSpec`), cross-platform path helpers (`expandPath`, `resolveDefaultLogDirectory`), and `evaluateScrollPause`. Keep all pure logic here so it runs without a VS Code host in `node --test`.
- `syntaxes/starfield-papyrus-log.tmLanguage.json`: Linear-time TextMate grammar for Papyrus log files (`Papyrus.0.log`..`Papyrus.3.log` and `starfield-log:` virtual tabs).
- `test/logTailer.test.js`: Cross-platform unit test suite run via `npm test`.
- `test/verifyVsix.js`: Pure-Node ZIP Central Directory verifier checking packaged `.vsix` contents.

## Cross-Platform & Memory Invariants

- **Never mix Windows and POSIX separators in `expandPath`**: normalize Windows-flavored paths with `path.win32.normalize` and POSIX paths with `path.posix.normalize` so behavior is identical across Windows, Linux, and macOS.
- **Keep log reading incremental and bounded**: `IncrementalLogReader.pollStream` must decode inside 64 KiB chunks without materializing a single huge file string, and `FilteredLogSession` must enforce `maxDisplayedEntries` via head-pointer ring trimming.
- **Keep `starfield-log:` decorations O(visible lines)**: only decorate `editor.visibleRanges` (padded by 50 lines) rather than scanning the entire virtual document.

## Verification Commands

```sh
npm test
npx --yes @vscode/vsce package --no-dependencies
node test/verifyVsix.js
```

## Public Repository Hygiene

- Never commit personal OS usernames, local machine paths, private Drive URLs, or credentials into any repository file or test fixture.
