# Changelog

All notable changes to the "Starfield Log Buttons" extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [v1.4.2] - 2026-12-17

### Added
- Dynamic active rotated Papyrus log tracking (`Papyrus.0.log`–`Papyrus.3.log`), retargeting live filter tabs, persistent match counts, tooltips, and timestamp jumps whenever you focus a rotated log tab while staying locked across `starfield-log:` filtered views and `.psc` scripts.
- Dynamic Home status-bar button labeling (`📜 Log` for `Papyrus.0.log`, `📜 Papyrus.1` / `📜 Papyrus.2` / `📜 Papyrus.3` for rotated logs) with full active-path tooltips.
- **Starfield: Switch Active Papyrus Log** (`starfieldLogButtons.selectLogFile`) command and **Manage Filters** quick-pick action listing detected `Papyrus.*.log` files with sizes and modified times.

### Changed
- Cleared cached active-log state when changing `starfieldLogButtons.logDirectory` or deactivating so folder switches pick up the new log target cleanly.

## [v1.4.1] - 2026-12-17

### Added
- Added a one-click `📜 Log` Home button to the left end of the status bar (immediately to the left of **Manage Filters**) to jump straight back to `Papyrus.0.log`.

### Changed
- Updated `openFullLog` to focus an already-open `Papyrus.0.log` tab across split editor groups instead of opening a duplicate tab.

## [v1.4.0] - 2026-12-17

### Added
- Dedicated **Starfield Logs** Activity Bar sidebar (`starfieldLogButtons.filtersView`) listing Built-in and Custom filters with live counts, rich tooltips, inline Pin/Edit/Delete actions, Move Up/Move Down reordering, and view toolbar controls.
- Persistent background match counting (`FilterCountTracker`) and `formatCompactCount` helper so status-bar and sidebar counts stay live even when filtered tabs are closed.
- Optional `pinned` flag on `starfieldLogButtons.customFilters` (default `true`) to declutter the status bar while keeping unpinned filters in the sidebar and **Manage Filters**.
- **Starfield: Filter Log by Selection** editor context menu action to create and open a custom filter directly from highlighted log text.
- Multi-term plain matching (`DSQT, DSQ` or `DSQT|DSQ`) in `compileMatcher` alongside literal substring and `/pattern/flags` regex modes.
- **Starfield: Reload All Filtered Views** and **Starfield: Close All Filtered Tabs** commands, plus a 1-click **Restore Buttons** notification when hiding status-bar buttons.

### Changed
- Replaced the modal **Manage Filters** menu with an interactive `createQuickPick` list featuring inline Edit, Pin/Unpin, and Delete buttons plus a single-field editor with named color swatches.
- Removed redundant `$(filter)` prefixes on individual status-bar filter buttons and switched counts to compact format (`4.9k`).
- Pre-filled `Criteria` with the entered filter name and auto-opened the filtered tab when adding a custom filter.

### Fixed
- Automatically closed orphaned `starfield-log:` tabs when custom filters are deleted via the sidebar, **Manage Filters**, or `settings.json`.
- Fixed the `editor/title` Live/Pause button icon to swap dynamically between `$(debug-pause)` and `$(play)` via `starfieldLogButtons.isLive`.
- Fixed the `README.md` preview image markup so VS Code's Extension tab scales it proportionally without vertical stretching.

## [v1.3.0] - 2026-12-17

### Added
- Multi-line Papyrus entry grouping (`PapyrusEntryGrouper`) attaching `stack:` and `.psc` frames across polls while preserving exact 1-based `sourceLine` numbers.
- Bounded per-tab ring buffer (`starfieldLogButtons.maxDisplayedEntries`, default `5000`) and `FilteredLogSession` virtual line map.
- Regular expression filter criteria (`/pattern/flags` with safe literal fallback) and optional `exclude` filtering on custom filters, plus Edit support in **Manage Filters**.
- Deterministic deduplicated filter tabs (`Papyrus - <Filter>.log`), pre-launch standby mode, and actionable missing-folder picker prompts.
- Editor title toolbar actions (`toggleLivePause`, `clearActiveView`, `openFullLog`), live match counts and rich `MarkdownString` tooltips on status-bar buttons, and `starfieldLogButtons.showStatusBarButtons` toggle.
- Lightweight `starfield-papyrus-log` TextMate grammar highlighting timestamps, `error:`, `warning:`, `stack:`, `.psc` script paths, and 8-hex FormIDs.
- Linux Steam/Proton `compatdata/1716740` log directory discovery and 3-OS Node 24 GitHub Actions CI.

### Changed
- Upgraded `IncrementalLogReader` to decode and split lines incrementally inside 64 KiB chunks (`pollStream`) with `ENOENT` disappearance/recreation reset handling.
- Scoped timestamp decorations to `editor.visibleRanges` (+/- 50 lines) and optimized `jumpToLog` with O(1) `sourceLine` lookup and `vscode.open` fallback for `>50 MB` logs.
- Fixed cross-platform `expandPath` separator normalization and `resolveDefaultLogDirectory` handling across Windows, Linux, and macOS.

### Fixed
- Fixed the 500ms poll vs 1,000ms suppression autoscroll lockout bug with directional upward-scroll pause detection (`evaluateScrollPause`) and user text-selection preservation.
- Removed duplicate manual `registerCustomFilters()` / `refreshStatusBarItems()` calls in `manageFilters()` and added full `onDidChangeConfiguration` reload handling.

## [v1.2.0] - 2026-11-30

### Added
- Extracted incremental byte-offset tail reader (`lib/logTailer.js`) with chunked reads, partial trailing-line buffering, and multi-byte UTF-8 boundary decoding.
- Added OneDrive-redirected Documents fallback detection (`OneDriveConsumer`, `OneDrive`, `~/OneDrive/Documents/...`) for default Starfield log discovery.
- Added Node unit test suite (`test/logTailer.test.js`) covering incremental appends, partial lines, UTF-8 chunk splits, log resets, path expansion, and OneDrive fallbacks.

### Changed
- Replaced per-tab full-file `readFileSync` polling with a single shared 500ms byte-offset poller that stops automatically when no filter tabs are open.
- Removed committed `.vsix` binaries from Git tracking and updated `.gitignore` / `.vscodeignore`.

### Fixed
- Fixed `LiveLogProvider` virtual document content memory leak when closing filter tabs or deactivating the extension.
- Fixed `context.subscriptions` growth when refreshing status bar items or custom filters.
- Removed duplicate `onDidChangeTextEditorSelection` mouse handler so `LogDocumentLinkProvider` alone handles clickable timestamps without firing twice.

## [v1.1.1] - 2026-09-20

### Added
- Added automatic expansion for `%USERPROFILE%`, `%USER%`, `%USERNAME%`, and `~`, plus auto-detection of `...\Logs\Script`.

## [v1.1.0] - 2026-09-20

### Added
- Added clickable timestamp hyperlinks in filtered views to jump directly to the matching line in `Papyrus.0.log`.
- Added Live / Pause autoscroll status bar toggle and automatic pause on manual upward scroll.
- Added automatic distinct status bar colors for custom filters.

### Changed
- Refactored log monitoring to track the active `Papyrus.0.log` with `fs.statSync` polling and automatic game-restart reset handling.

## [v1.0.0] - 2026-09-20

### Added
- Initial release with `Error` and `Warning` status bar filter buttons, live auto-scrolling virtual log views, custom filter management, and configurable log folder selection.
