## Highlights in v3.6.0

### Windows Desktop App & CLI (`x86_64`)
- Added native Windows `x86_64` desktop app installer (`Statecraft-windows-x86_64-setup.exe`, unsigned per-user NSIS) and standalone CLI archive (`statecraft-windows-x86_64.zip`) with bundled local stack, Node.js runtime, and `statecraft.exe`.
- Added cross-platform file locking with Windows `.holder` companion files, handle-anchored `cap-std` filesystem confinement, unprivileged NTFS directory junctions, Windows Job Object / `taskkill` process-tree cleanup, `ShellExecuteW` deep links and editor launching, and Windows User `PATH` & MCP (`%APPDATA%\Claude\claude_desktop_config.json`) setup.
- Resolved `.cmd` shims (`npm.cmd`, `corepack.cmd`, `pnpm.cmd`) across the live design-system builder and stripped `\\?\` verbatim paths across CLI, sync, and UI surfaces.

### Intel Mac DMG, Homebrew Tap & In-App Updater
- Added signed and notarised Intel Mac (`x64`) desktop DMG (`Statecraft-macos-x64.dmg`) alongside Apple Silicon.
- Added manual-only in-app update checking (`Check for updates…` in the system tray) backed by atomic `latest.json` publishing.
- Added automated Homebrew tap publishing (`statecraftapp/homebrew-tap`) for macOS and Linux formulas/casks.
