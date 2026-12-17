# Starfield Log Buttons

A VS Code extension that live-streams your Starfield `Papyrus.0.log` (and rotated `Papyrus.1–3.log` logs) with stack-aware filter tabs and a dedicated sidebar. Click the **Starfield Logs** Activity Bar view or status-bar buttons to watch errors, warnings, or custom mod tags with live persistent match counts, and click any timestamp to jump straight to that line in the active full log.

![Starfield Log Buttons extension in VS Code showing live filtered Papyrus log tabs and status bar controls](https://github.com/user-attachments/assets/07b6c0f6-09df-400b-8a43-ed4531ee3b34)

## Features

- **Dedicated "Starfield Logs" Sidebar:**
  - Browse **Built-in Filters** (`Error`, `Warning`) and **Custom Filters** in the Activity Bar with live comma-formatted match counts (or `Standby` when `Papyrus.0.log` is absent).
  - Edit, delete, reorder (`Move Up` / `Move Down`), or pin/unpin custom filters directly from inline item buttons and the view toolbar (**Add**, **Reload All**, **Close All**, **Open Full Log**, **Toggle Status Bar**).
- **Persistent Background Counts & Decluttered Status Bar:**
  - Click the `📜 Log` Home button on the left end of the status bar (next to **Manage Filters**) to jump straight back to your active Papyrus log tab—focusing the existing tab across split editor groups instead of opening a duplicate. Focusing a rotated log (`Papyrus.1.log`–`Papyrus.3.log`) or using **Switch Active Papyrus Log** automatically updates the button (`📜 Papyrus.1`) and retargets all live filter views, counts, and timestamp jumps while staying locked across filtered tabs and `.psc` scripts.
  - Match counts update continuously in the background even when filter tabs are closed, using compact status-bar labels (`Error (4.9k)`, `DarkStar (55)`) and exact counts in tooltips and the sidebar.
  - Pin only your high-priority custom filters to the status bar (`pinned: true/false`) while keeping everything else one click away in the sidebar and **Manage Filters**.
- **Zero-Friction Filter Creation & Single-Field Editing:**
  - Right-click any selected text in a Papyrus log (`Starfield: Filter Log by Selection`) to turn it into a filter and open its live tab in one step.
  - **Manage Filters** opens an interactive filter picker with inline **Edit**, **Pin/Unpin**, and **Delete** row buttons (with automatic orphan-tab cleanup), plus a single-field editor with named color swatches.
- **Multi-Term Plain Matching, Regex & Exclude Rules:**
  - Plain filter text matches case-insensitively (`[DS.TGO]`), and comma- or pipe-separated plain terms (`DSQT, DSQ` or `DSQT|DSQ`) match entries containing **any** term without needing regex syntax.
  - Wrap criteria in `/pattern/flags` (such as `/error|exception/i`) for full regular expressions, and add an optional `exclude` rule to suppress noisy lines.
- **Stack-Aware Grouping, Dynamic Toolbar & Large-Log Performance:**
  - Groups `[HH:MM:SS]` headers with following `stack:` and `.psc` frames across polls, pauses autoscroll automatically when scrolling up or selecting text, updates the editor title icon dynamically (`Live` vs. `Paused`), and streams 50+ MiB logs in 64 KiB chunks.
  - Includes a lightweight TextMate grammar (`starfield-papyrus-log`) and cross-platform discovery across Windows `Documents`, OneDrive-redirected folders, and Linux Steam/Proton `compatdata/1716740`.

## Installation

### Option A: Install from `.vsix` Package (Recommended)

1. Download **`starfield-log-buttons-1.4.2.vsix`** from the [Releases](https://github.com/RealFearTheReaper/Starfield-Log-Buttons/releases) page.
2. In VS Code, open the Extensions view (`Ctrl+Shift+X`).
3. Click the `...` menu in the top-right corner of the Extensions panel and select **Install from VSIX...**.
4. Select `starfield-log-buttons-1.4.2.vsix`.

### Option B: Install from Repository Source

1. Clone or download this repository.
2. In VS Code, press `Ctrl+Shift+P` and run **Developer: Install Extension from Location...**.
3. Select the repository root folder.

## How to Use

1. Open the **Starfield Logs** sidebar from the Activity Bar or click any filter button in the status bar (**Error**, **Warning**, or a pinned custom filter).
2. Right-click any mod tag or script name in a Papyrus log and choose **Starfield: Filter Log by Selection** to create a filter and open its tab immediately.
3. Click any timestamp (such as `[01:23:45]`) to jump directly to that line in the active Papyrus log (`Papyrus.0–3.log`).
4. Scroll up or select stack frames to pause autoscroll automatically, or use the editor title toolbar to pause/resume, reload all views, clear the tab, or open the active Papyrus log. Use **Starfield: Switch Active Papyrus Log** (or **Manage Filters**) to pick any `Papyrus.*.log` directly.

### Managing Custom Filters

- Open **Manage Filters** from the status bar or Command Palette (`Starfield: Manage Custom Log Filters`) to add, edit, pin/unpin, or delete custom filters in place without reopening the menu.
- Each custom filter accepts **Criteria** (`Plain text`, comma/pipe multi-term `DSQT, DSQ` / `DSQT|DSQ`, or `/regex/flags`), optional **Exclude**, a named palette swatch or custom CSS color, and a `pinned` status-bar toggle.

## Settings & Commands

| Setting / Command | Default / Purpose |
| --- | --- |
| `starfieldLogButtons.logDirectory` | Auto-detects Windows Documents, OneDrive, or Proton `compatdata/1716740` |
| `starfieldLogButtons.maxDisplayedEntries` | `5000` (set `0` for unlimited entries per tab) |
| `starfieldLogButtons.showStatusBarButtons` | `true` (toggles status-bar buttons with a 1-click **Restore Buttons** prompt) |
| `starfieldLogButtons.customFilters` | Array of `{ id, name, criteria, exclude?, color?, pinned? }` filter rules |
| `Starfield: Filter Log by Selection` | Creates a custom filter from the selected log text and opens its tab |
| `Starfield: Reload All Filtered Views` | Re-scans the active Papyrus log across all open filtered tabs and background counts |
| `Starfield: Close All Filtered Tabs` | Closes all open `starfield-log:` filtered tabs across editor groups |
| `Starfield: Clear Filtered Log View` | Clears entries from the active filtered tab |
| `Starfield: Open Full Papyrus.0.log` | Opens or focuses the active Papyrus log tab across editor groups (also via `📜 Log` / `📜 Papyrus.<N>`) |
| `Starfield: Switch Active Papyrus Log` | Picks and activates any `Papyrus.*.log` in your log folder (also in **Manage Filters**) |

## License

MIT
