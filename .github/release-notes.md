## Highlights in v3.5.0

### Linux Desktop App (`.deb` and `.AppImage`)
- Added native Linux x86_64 desktop app releases (`Statecraft-linux-x86_64.deb` and `Statecraft-linux-x86_64.AppImage`) built on Ubuntu 22.04 (glibc 2.35+) with bundled local stack, Node runtime, and `statecraft` CLI.
- Added Linux single-instance & `statecraft://` deep-link forwarding, in-place `exec` restart with PATH re-enrichment, high-contrast tray icon, and graceful quit-on-close when no StatusNotifierWatcher tray host is running.
- Added non-recursive `inotify` watching for live design-system repositories on Linux (skipping `node_modules/`, `.git/`, `target/`, and other build caches, dynamically watching newly created subdirectories, and surfacing actionable `fs.inotify.max_user_watches` diagnostics).
- Added rootless user-owned CLI symlink install/uninstall in `$XDG_BIN_HOME` / `~/.local/bin`, AppImage ephemeral FUSE mount guards for CLI and MCP setup, actionable `*.localhost` DNS diagnostics, and platform-neutral copy across the desktop shell and editor.
