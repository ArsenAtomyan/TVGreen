# TVGreen

Hotkey-friendly IPTV Player with dynamic buffering that adapts to your internet connection.

**Version: v1.7**

## Features

- M3U / extended M3U playlist support (up to 2 playlist URLs, or upload a file)
- Custom channels with fixed positions
- Dynamic buffering — measures real per-segment download speed and adjusts the HLS.js buffer target automatically
- TV-style channel dial (type digits, navigate after a short idle)
- Configurable VLC-style hotkeys (press `S` to open Settings)
- Auto-hiding OSD controls
- Robust HLS error recovery with retry logic
- Audio track switching (HLS.js and native)
- Screen wake lock + stall/audio watchdogs for 24/7 sessions
- **Stop-loading button** — cancel the current channel fetch without a manual stop (hotkey `x` by default; visibility toggle in Settings)
- **Silent dead-link scanner** — tests other channels in the background while you watch a working one; dead channels are hidden from the list and prev/next navigation. Toggles for scanner on/off, "hide permanently until rescan", "auto-retry" with an interval, and a "Reset hidden channels / rescan" button. Results persist in localStorage.
- **Start muted** — toggle in Settings; player starts muted at launch while mute/volume controls still work normally afterwards
- **Auto-skip** — if a channel hasn't started within N seconds (default 120, adjustable, 0 disables), the player moves to the next channel with a toast. Never skips after a manual stop.
- **Channel 0** — personal media channel (dial `0` or pick from the list). Source can be a YouTube playlist (embedded player, autoplay, auto-next, skips non-embeddable videos) or a local folder (sorted by name, autoplay, auto-next). Shuffle and loop toggles. Uses the same controls/hotkeys. Scanner and auto-skip ignore channel 0.

## Browser notes

- **YouTube playback** requires the app to be served over `http(s)://` (e.g. GitHub Pages). It will not work from a local `file://` URL. Some videos block embedding and are skipped automatically.
- **Local folder** uses the File System Access API where available (Chrome/Edge) and remembers the folder; the browser may ask for one click to re-grant access after a restart. Firefox and Safari fall back to a folder picker and require re-picking each session.
- **Autoplay with sound** may be blocked until you interact with the page. If "Start muted" is on, autoplay always works; otherwise the first video may start muted or wait for one click depending on the browser.

## Storage

All settings are saved to `localStorage` under `iptv_player_settings_v4` (with automatic migration from the older v3/v2 keys). Hidden dead channels are stored in the same object under `scanner.deadMap`.