# TVGreen (v1.7)
Hotkey friendly IPTV Player (with dynamic buffering depending on internet connection)

## What's New in v1.7
- **Stop-loading button**: Cancels active channel fetching/buffering (default hotkey: `X`). Toggle button visibility in Settings.
- **Silent background dead-link scanner**: Probes other channels while you watch a working stream, hiding links that fail twice. Includes separate toggles for hiding permanently until rescan and auto-retrying after a configurable interval (default 24h), plus a Reset / Rescan button.
- **Start muted setting**: Choose whether the player launches muted or with sound.
- **Auto-skip unresponsive channels**: Automatically skips to the next channel if a stream hasn't started playing within 2 minutes (configurable in Settings).
- **Channel 0 (Personal Media)**: Dial `0` or pick Channel 0 from the list to autoplay a YouTube playlist or a local video folder with auto-next, shuffle, and loop. Ignored by the dead-link scanner and auto-skip timer.