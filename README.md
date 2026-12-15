# Starfield Log Buttons

A VS Code extension that live-streams and auto-scrolls your Starfield `Papyrus.0.log`. Add one-click filter buttons to your status bar, jump straight to full log lines via clickable timestamps, and pause or resume live scrolling anytime.

<img width="2595" height="1946" alt="Starfield Log Buttons extension in VS Code showing live filtered Papyrus log tabs and status bar controls" src="https://github.com/user-attachments/assets/07b6c0f6-09df-400b-8a43-ed4531ee3b34" />

## Features

- **Manage Filters & Live/Pause Controls:**
  - **Manage Filters** sits on the left side of your status bar.
  - **Live/Pause** sits beside it and shows your current autoscroll state (`$(play) Live` or `$(debug-pause) Paused`).
  - Scrolling up in any log view pauses autoscroll automatically so you never lose your place.
  - Clicking **Live/Pause** resumes live tailing and jumps straight back to the bottom.
- **Clickable Timestamp Hyperlinks:**
  - Timestamps in filtered views (such as `[12:34:56]`) render as clickable document links.
  - Clicking a timestamp opens `Papyrus.0.log` and jumps to that exact line in the full log.
- **Default Filters:**
  - **Error:** Opens a live view showing all lines containing `error:`.
  - **Warning:** Opens a live view showing all lines containing `warning`.
- **Dynamic Custom Filters:**
  - Add custom searches for any mod tag or script name.
  - Each custom filter gets a distinct color on your status bar automatically.
- **Incremental Live Streaming:**
  - Filtered views load existing matches from `Papyrus.0.log` on open.
  - One shared byte-offset poller reads newly appended bytes every 500ms and fans matches out to all open filter tabs. When no filter tabs are open, polling stops completely.
- **Portable Log Path Detection:**
  - Resolves `%USERPROFILE%\Documents\My Games\Starfield\Logs\Script` automatically and handles OneDrive-redirected Documents folders on Windows.
  - Set any custom folder via **Starfield: Choose Papyrus Log Folder** or the `starfieldLogButtons.logDirectory` setting.

## Installation

### Option A: Install from `.vsix` Package (Recommended)

1. Download **`starfield-log-buttons-1.2.0.vsix`** from the [Releases](https://github.com/RealFearTheReaper/Starfield-Log-Buttons/releases) page.
2. In VS Code, open the Extensions view (`Ctrl+Shift+X`).
3. Click the `...` menu in the top-right corner of the Extensions panel and select **Install from VSIX...**.
4. Select `starfield-log-buttons-1.2.0.vsix`.

### Option B: Install from Repository Source

1. Clone or download this repository.
2. In VS Code, press `Ctrl+Shift+P` and run **Developer: Install Extension from Location...**.
3. Select the repository root folder.

## How to Use

1. Click any filter button in the status bar (**Error**, **Warning**, or your custom filters).
2. A live virtual tab (`starfield-log:...`) opens with matching log lines.
3. As Starfield writes to `Papyrus.0.log`, matching lines stream in real time and auto-scroll.
4. Click any timestamp (such as `[01:23:45]`) to jump directly to that line inside `Papyrus.0.log`.
5. Scroll up anytime to pause autoscroll. Click **Live/Pause** on the status bar to resume and jump back to the bottom.

### Managing Custom Filters

- Click **Manage Filters** on the left side of the status bar.
- Choose **Add a custom filter**, then enter a button label (such as `MyMod`) and the search text to match (such as `[MyMod]`).
- Choose **Remove a custom filter** to delete any custom button.

## License

MIT
