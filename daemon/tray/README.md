# Statecraft desktop app

The macOS desktop app. It is a Tauri 2 app with a Dock icon, a main window and
a menu-bar menu. The main window shows a small local page first
(`src/App.tsx`, `src/SplashOffline.tsx`), then loads the editor from the local
stack or from a team server.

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

On first launch the app opens its main window and adds a menu-bar icon.
Closing the window hides it. Sync keeps running until you quit.

`npx tauri dev` (or `cargo tauri dev`) hot-reloads both the Rust backend
(restart on file save) and the React frontend (HMR via Vite).

## Release build

Two build variants, cleanly isolated from each other:

```
cd daemon/tray

# Release — bundles as Statecraft.app (app.statecraft.sync) with the
# one-machine stack inside it. State under ~/.statecraft/.
npm run build:local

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
- `daemon/target/release/bundle/macos/Statecraft.app`
  - `Contents/MacOS/statecraft-tray` — the tray binary
  - `Contents/Resources/statecraft` — the bundled CLI
  - `Contents/Resources/local/` — the bundled local stack (`dist-local/`)
  - `Contents/Resources/node/` — the bundled Node.js runtime (`node-runtime/`)
- `daemon/target/release/bundle/dmg/Statecraft_<version>_aarch64.dmg`

Produces (dev):
- `daemon/target/release/bundle/macos/Statecraft Dev.app`
- `daemon/target/release/bundle/dmg/Statecraft Dev_<version>_aarch64.dmg`

For hot-reload development, `npm run tauri:dev:dev` is the
`cargo tauri dev` equivalent.

Local builds are not signed or notarised, so macOS blocks them on another
person's Mac. `.github/workflows/release.yml` signs and notarises the app for
each release.

### CLI inside the bundle

After installing the `.app`, the CLI is reachable at:

```
/Applications/Statecraft.app/Contents/Resources/statecraft
```

To run it as `statecraft`, link it into a folder on your `PATH`:

```sh
ln -s /Applications/Statecraft.app/Contents/Resources/statecraft /usr/local/bin/statecraft
```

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
