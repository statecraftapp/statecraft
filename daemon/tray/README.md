# Statecraft desktop app

The cross-platform desktop app (macOS Apple silicon & Intel, Linux `.deb` / `.AppImage`, and Windows `x86_64` NSIS installer). It is a Tauri 2 app with a main window and a system-tray / menu-bar menu. The main window shows a small local page first (`src/App.tsx`, `src/SplashOffline.tsx`), then loads the editor from the local stack or from a team server.

The app does not run folder sync in-process. In Local mode, sync runs in the
local stack's `statecraft sync --local` process; in team-server mode, the app
spawns and manages a `statecraft sync` child process (`TeamSync` in
`src-tauri/src/state.rs`). In both modes, `src-tauri/src/sync_process.rs` reads
that process's status files and signals it.

## Layout

```
daemon/tray/
  src/                      First-run and offline pages, before the editor loads
    App.tsx                 Choose Local mode or a team server, then sign in
    SplashOffline.tsx       Shown while the local stack starts, or if it fails
  src-tauri/                Rust backend
    tauri.conf.json         Window, bundle and deep-link settings
    src/
      main.rs               App setup: window, menu-bar icon, deep links
      state.rs              App state: mode, auth, sync folder
      commands.rs           IPC handlers the editor calls
      sync_process.rs       Reads sync status and signals the sync process
      tray.rs               Menu-bar menu
      nav_guard.rs          Keeps the window on allowed origins
```

## Dev workflow

`tauri.conf.json` bundles `daemon/target/release/statecraft`, `dist-local/`, and
`daemon/tray/node-runtime/` as `bundle.resources`. On a clean checkout, either
build those once (`npm run build:local && node scripts/local/fetch-node.mjs`
from the repo root, plus `npm run build:cli:prod` in `daemon/tray`) or skip
bundled resources during UI iteration with `TAURI_CONFIG`:

```sh
cd daemon/tray
npm install

# Run Vite + Tauri dev concurrently (uses @tauri-apps/cli from node_modules;
# `cargo tauri` also works if you have `cargo install tauri-cli`).
TAURI_CONFIG='{"bundle":{"resources":[]}}' npx tauri dev
```

On first launch the app opens its main window and adds a menu-bar / system-tray icon.
Closing the window hides it (when a system tray host is available). Sync keeps running until you quit.

`npx tauri dev` (or `cargo tauri dev`) hot-reloads both the Rust backend
(restart on file save) and the React frontend (HMR via Vite).

## Release build

Two build variants, cleanly isolated from each other:

```
cd daemon/tray

# Release (macOS) — bundles as Statecraft.app (app.statecraft.sync) with the
# one-machine stack inside it. State under ~/.statecraft/.
npm run build:local

# Release (Linux) — builds .deb and .AppImage bundles.
npm run build:local:linux

# Release (Windows) — builds the unsigned NSIS installer (.exe).
npm run build:local:windows

# Development — bundles as Statecraft Dev.app (app.statecraft.sync.dev).
# Uses the `npm run dev` editor and canvas ports; state under
# ~/.statecraft-dev/. Safe to install alongside the release build.
npm run build:dev
```

`build:local` builds the local stack (`npm run build:local`), downloads the
pinned Node.js runtime (`scripts/local/fetch-node.mjs`), builds the release CLI,
and runs `cargo tauri build`. `build:dev` builds the CLI with `--features dev`
and runs `cargo tauri build` with `src-tauri/tauri.dev.conf.json` for its
product name and bundle identifier.

Produces (release):
- **macOS (`aarch64` or `x64`):**
  - `daemon/target/<target>/release/bundle/macos/Statecraft.app`
    - `Contents/MacOS/statecraft-tray` — the tray binary
    - `Contents/Resources/statecraft` — the bundled CLI
    - `Contents/Resources/local/` — the bundled local stack (`dist-local/`)
    - `Contents/Resources/node/` — the bundled Node.js runtime (`node-runtime/`)
  - `daemon/target/<target>/release/bundle/dmg/Statecraft_<version>_<arch>.dmg`
- **Linux (`x86_64`):**
  - `daemon/target/release/bundle/deb/Statecraft_<version>_amd64.deb`
  - `daemon/target/release/bundle/appimage/Statecraft_<version>_amd64.AppImage`
- **Windows (`x86_64`):**
  - `daemon/target/release/bundle/nsis/Statecraft_<version>_x64-setup.exe`

Produces (dev, macOS):
- `daemon/target/release/bundle/macos/Statecraft Dev.app`
- `daemon/target/release/bundle/dmg/Statecraft Dev_<version>_<arch>.dmg`

For hot-reload development, `npm run tauri:dev:dev` is the
`cargo tauri dev` equivalent.

Local macOS builds are not signed or notarised, so Gatekeeper blocks them on
another person's Mac. `.github/workflows/release.yml` signs and notarises both
Apple silicon and Intel macOS builds for each release.

### CLI inside the bundle

- **macOS:** After installing `Statecraft.app`, the bundled CLI lives at
  `/Applications/Statecraft.app/Contents/Resources/statecraft` and can be linked
  into `/usr/local/bin/statecraft` from **Account → Desktop** (or manually via
  `ln -s /Applications/Statecraft.app/Contents/Resources/statecraft /usr/local/bin/statecraft`).
- **Linux (`.deb`):** Installing the `.deb` places the bundled CLI under the
  package resource directory; **Account → Desktop** links it into
  `$XDG_BIN_HOME/statecraft` (or `~/.local/bin/statecraft`) without root.
  *(AppImage runs from an ephemeral FUSE mount, so use the `.deb` or standalone
  CLI archive for a persistent `statecraft` command on `PATH`.)*
- **Windows (NSIS):** The per-user installer places `statecraft.exe`, `local/`,
  and `node/` under `%LOCALAPPDATA%\Statecraft\`; **Account → Desktop** adds
  that directory to your User `PATH`.

## Auth + settings storage

Each build variant isolates its state under its own directory:

- **Prod** — `~/.statecraft/` (`auth.json`, `session.txt`, `settings.json`)
- **Dev** — `~/.statecraft-dev/`

The CLI bundled inside each `.app` matches — the prod CLI reads/writes
prod state, the dev CLI reads/writes dev state. Install both `.app`s
side by side and they'll never clobber each other.

## Backend server

With no server saved in settings, both variants use the one-machine stack
(`http://127.0.0.1:3290`, `DEFAULT_BACKEND_URL` in
`daemon/core/src/build_info.rs`). To use a team server, choose **Join a team
server…** in the app, or run `statecraft login <editor URL>`.

The sync folder path is stored in `settings.json` in the same state
directory.
