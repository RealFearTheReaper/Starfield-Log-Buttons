# Starfield Log Buttons

A VS Code extension that live-streams your Starfield `Papyrus.0.log` with stack-aware filter tabs. Click status-bar buttons to watch errors, warnings, or custom mod tags in real time, and click any timestamp to jump straight to that line in the full log.

<img width="2595" height="1946" alt="Starfield Log Buttons extension in VS Code showing live filtered Papyrus log tabs and status bar controls" src="https://github.com/user-attachments/assets/07b6c0f6-09df-400b-8a43-ed4531ee3b34" />

## Features

- **Stack-Aware Multi-Line Filtering:**
  - Groups each `[HH:MM:SS]` header with its following `stack:` and `.psc` frame lines across polls.
  - Matching a script name or FormID inside a stack frame preserves the parent error header and clickable timestamp.
- **Deduplicated Filter Tabs & Standby Mode:**
  - Filter buttons open clean, deduplicated tabs (`Papyrus - Error.log`, `Papyrus - Warning.log`, or your custom filters) and focus existing tabs instead of opening duplicates.
  - Open any filter before launching Starfield to enter standby mode (`# Waiting for Papyrus.0.log...`), which starts streaming automatically as soon as the game creates the log.
- **Selection-Safe Autoscroll & Editor Toolbar:**
  - Scrolling up or highlighting text in a filtered tab pauses autoscroll immediately without wiping your selection.
  - Use the editor title toolbar or status bar **Live/Pause** button to resume tailing, clear the current tab, or jump to the full `Papyrus.0.log`.
- **Regex & Exclude Rules:**
  - Plain filter criteria match case-insensitively as literal text so mod tags such as `[DS.TGO]` never misfire.
  - Wrap criteria in `/pattern/flags` (such as `/error|exception/i`) for regular expressions, and add an optional `exclude` rule to suppress noisy lines.
- **Large-Log Performance & Syntax Highlighting:**
  - Streams 50+ MiB logs in 64 KiB chunks, caps each open tab at 5,000 entries by default (`starfieldLogButtons.maxDisplayedEntries`), scopes timestamp decorations to the visible viewport, and falls back cleanly for `>50 MB` timestamp jumps.
  - Includes a lightweight TextMate grammar (`starfield-papyrus-log`) for timestamps, `error:`, `warning:`, `stack:`, `.psc` line numbers, and 8-hex FormIDs.
- **Cross-Platform Log Discovery:**
  - Automatically checks Windows `Documents`, OneDrive-redirected folders, and Linux Steam/Proton `compatdata/1716740` prefixes.

## Installation

### Option A: Install from `.vsix` Package (Recommended)

1. Download **`starfield-log-buttons-1.3.0.vsix`** from the [Releases](https://github.com/RealFearTheReaper/Starfield-Log-Buttons/releases) page.
2. In VS Code, open the Extensions view (`Ctrl+Shift+X`).
3. Click the `...` menu in the top-right corner of the Extensions panel and select **Install from VSIX...**.
4. Select `starfield-log-buttons-1.3.0.vsix`.

### Option B: Install from Repository Source

1. Clone or download this repository.
2. In VS Code, press `Ctrl+Shift+P` and run **Developer: Install Extension from Location...**.
3. Select the repository root folder.

## How to Use

1. Click any filter button in the status bar (**Error**, **Warning**, or a custom filter).
2. Review incoming entries in the `Papyrus - <Filter>.log` tab, which shows live match counts on its status-bar button.
3. Click any timestamp (such as `[01:23:45]`) to jump directly to that line in `Papyrus.0.log`.
4. Scroll up or select stack frames to pause autoscroll automatically, or use the editor title icons to pause/resume, clear the tab, or open `Papyrus.0.log`.

### Managing Custom Filters

- Click **Manage Filters** on the status bar to add, edit, or remove custom filters, clear all open filtered views, open `Papyrus.0.log`, choose your log folder, or toggle status-bar buttons.
- Each custom filter accepts a **Criteria** string (literal text or `/regex/flags`) and an optional **Exclude** pattern.

## Settings & Commands

| Setting / Command | Default / Purpose |
| --- | --- |
| `starfieldLogButtons.logDirectory` | Auto-detects Windows Documents, OneDrive, or Proton `compatdata/1716740` |
| `starfieldLogButtons.maxDisplayedEntries` | `5000` (set `0` for unlimited entries per tab) |
| `starfieldLogButtons.showStatusBarButtons` | `true` (toggle visibility via **Starfield: Toggle Log Buttons in Status Bar**) |
| `starfieldLogButtons.customFilters` | Array of `{ id, name, criteria, exclude?, color? }` filter rules |
| `Starfield: Clear Filtered Log View` | Clears entries from the active filtered tab |
| `Starfield: Open Full Papyrus.0.log` | Opens the active `Papyrus.0.log` directly |

## License

MIT
