# Statecraft daemon

This folder holds the Rust code for the `statecraft` command-line tool and the
desktop app. Both keep a folder on your computer in sync with the Statecraft
backend, so you can edit states as files in any editor.

## Build

Generate the embedded JS bundles once from the repository root, then build the
CLI:

```sh
npm run build:embedded
cd daemon
cargo build --release -p statecraft
```

The binary is written to `daemon/target/release/statecraft`.

The binary includes JavaScript bundles from `core/src/*_embedded/`. These are
generated at build time from the TypeScript sources (gitignored) via
`npm run build:embedded` (or automatically by `daemon/core/build.rs` when
`node_modules` is present).

## Use

```sh
# Start Statecraft on this computer and open the editor
statecraft local start

# Sign in to a team server, using its editor URL
statecraft login https://editor.example.com

# Sign in without a browser
STATECRAFT_PASSWORD=… statecraft login --email you@example.com

# Keep a folder in sync
statecraft sync ~/Statecraft

# Connect a coding agent such as Claude Code, Cursor or Codex
statecraft mcp install
```

Run `statecraft --help` to see every command.

## Files on disk

Each project is a folder:

```
<workspace>/
  <project>/
    project.json
    transitions.json
    states/
      _order.json
      sign-in.jsx
      …
  _design-systems/
    <design-system>.yaml
```

Every frame on the canvas is a file in `states/`. A frame that is not in
`transitions.json` is a draft.

Settings and sign-in tokens are kept in `~/.statecraft/`. Development builds
use `~/.statecraft-dev/` so the 2 can run side by side. Tokens are stored as
plain text in `auth.json` (desktop app) or `cli-auth.json` (command line).

## How sync works

The server holds each project as a [Yjs](https://yjs.dev) document. The daemon
reads it through the `yrs` crate and writes it to files. It never changes its own
copy of the document (`core/src/project_files.rs`):

1. The daemon finds what changed in the files since they last matched the app.
   `.sync-state.json` in each project's folder records what each file held then.
2. The daemon sends those changes to the server with `sync.applyEdits`.
3. The server applies them. If a frame's code changed in the app and in its file,
   the server keeps the newer change and saves the other in **Frame history**
   (`backend/lib/syncEdits.ts`). If a frame's name or size, a transition or a
   sticky note changed in both, the server keeps the app's version.
4. The daemon writes the document to the files. It only replaces a file that
   still holds what it last read or wrote, so an edit that is not sent yet stays
   in its file.

"Newer" compares the time of each change. The server corrects for the difference
between the computer's clock and its own.

It runs 2 loops:

- **Project sync.** Each open project gets new edits over a WebSocket and writes
  them to disk. It also pushes changes from disk to the backend. If the
  WebSocket is down, it polls over HTTP every 2 to 10 seconds.
- **Project discovery.** Every 5 seconds, the daemon checks which projects you can access. It starts syncing new ones and
  stops syncing ones you can no longer see.

If you lose access to a project, or its workspace is deleted, the daemon stops
syncing it. Its folder stays where it is.

### When a project is deleted

The daemon asks the server about each linked project that is missing from the
project list (`core/src/folder_removal.rs`). It removes files only if the server
says that the project is in Trash or was deleted for good.

- **In Trash.** The daemon sends any unsent edits, then removes the project's
  files. Restoring the project brings them back to the same folder.
- **Deleted for good.** The daemon removes files that match what the server had.
  It keeps files with later edits, and you can import them as a new project.

Other files in the folder are left alone.

### When a folder or file is deleted on disk

A project folder or frame file that is missing for 10 seconds moves to Trash. The
daemon waits until nothing else has gone missing in that time, for up to 60 seconds.
It then sends everything in 1 call to `sync.deleteItems`, so 1 **Undo** brings it
all back.

- A file that is renamed without other changes stays the same frame.
- A project folder that is moved within the sync folder is followed.
- If the sync folder or its `.statecraft-sync.json` file is missing, nothing is
  deleted.
- A viewer cannot delete anything, so the files come back.

### Which folder belongs to a project

The daemon links each folder to a project by ID (`core/src/folder_links.rs`). The
link is kept in 2 places, and either can repair the other:

- `.sync-state.json` in the project's folder
- `sync-folders.json` in the settings folder

These rules follow:

- **You can rename or move a project's folder** within the sync folder. The
  daemon finds it by ID.
- **A folder the daemon does not know is never changed.** If its name is needed,
  the project gets the next one, such as `checkout-2`.
- **2 servers can share a sync folder.** Each link includes the server's ID.

The sync folder has a hidden file, `.statecraft-sync.json`. If that file goes
missing, the folder was replaced or emptied, and syncing pauses. To carry on, put
the folder back or choose it again.

## How design systems are built

A design system's `statecraft.yaml` says how to build it. Without
`build.bundler`, the daemon builds it with the built-in bundler in
`core/src/importer/bundler.rs`.

With `build.bundler`, the daemon runs the build driver: a Node script, built
from `services/build-driver/` and embedded in the binary. The driver runs the
repo's own bundler with the repo's own config. Statecraft sets only the
entries, the output files and the shared packages such as React. The driver
writes `bundle.js`, `bundle.css`, `assets/` and `peers/`, the shared packages
that frames load.

After each build on a computer with the repository, the daemon starts the
bundler's dev server for live frames (`core/src/importer/dev_server.rs`):

- The canvas posts each frame's code to the dev server, so the repo's CSS tool
  sees new class names.
- A changed stylesheet replaces the old one in the frame.
- A changed component updates in the frame without a reload. Vite, Nuxt and
  Astro use Vite's own updates. webpack, Rspack and Rsbuild use webpack's hot
  updates. Rollup, tsup and tsdown frames import the new build.
- Next.js frames reload, because Next's copy of webpack cannot write hot
  updates as ES modules.

Every 30 seconds, the daemon restarts a dev server that stopped, at most once
every 2 minutes.

## Code layout

```
daemon/
  core/    library with the sync, import and validation logic
  cli/     the statecraft command-line tool
  tray/    the macOS desktop app, built with Tauri
```

Useful starting points in `core/src/`:

- `backend_client.rs` calls the backend over HTTP and WebSocket.
- `sync_engine.rs` syncs 1 project.
- `sync_daemon.rs` finds projects and starts or stops their sync.
- `serializer.rs` converts between project folders and Yjs documents.
- `importer/` builds a design system from a local repository.
- `importer/native_build.rs` runs the build driver.

## Known limits

- Sign-in tokens are stored as plain text, not in the system keychain.
- If you edit offline, edits merge when you reconnect, but there is no record
  of what merged.
