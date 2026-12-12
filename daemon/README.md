# Statecraft daemon

This folder holds the Rust code for the `statecraft` command-line tool and the
desktop app. Both keep a folder on your computer in sync with the Statecraft
backend, so you can edit states as files in any editor.

## Build

```sh
cd daemon
cargo build --release -p statecraft
```

The binary is written to `daemon/target/release/statecraft`.

The binary includes JavaScript bundles from `core/src/*_embedded/`. These are
built from the TypeScript in `src/` and committed to git, so `cargo build`
works without Node. If you change their sources, rebuild them with the
`build:*` scripts in the root `package.json`. `npm run check` fails if they
are out of date.

## Use

```sh
# Start Statecraft on this computer and open the editor
statecraft local start

# Sign in to a team server, using its editor URL
statecraft login --server https://editor.example.com

# Sign in without a browser
STATECRAFT_PASSWORD=… statecraft login --email you@example.com

# Keep a folder in sync
statecraft sync ~/Statecraft

# Connect a coding agent such as Claude Code, Cursor or Codex
statecraft mcp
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

The daemon uses [Yjs](https://yjs.dev), through the `yrs` crate, so edits from
the browser and from files on disk merge without conflicts.

It runs 2 loops:

- **Project sync.** Each open project polls the backend for new edits and
  writes them to disk. It also pushes changes from disk to the backend. Idle
  projects poll less often: at most every 10 seconds on a local backend.
- **Project discovery.** Every 8 seconds (5 seconds on a local backend), the
  daemon checks which projects you can access. It starts syncing new ones and
  stops syncing ones you can no longer see.

When a project disappears, the daemon moves its folder to
`<sync folder>/_archived/` with a timestamp. It does not delete anything. If a
check returns no projects at all, the daemon does not archive anything, in
case the empty result is an error.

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
- A changed component updates in the frame without a reload. Vite and Nuxt
  use Vite's own updates. webpack, Rspack and Rsbuild use webpack's hot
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

- `convex_client.rs` calls the backend over HTTP.
- `sync_engine.rs` syncs 1 project.
- `sync_daemon.rs` finds projects and starts or stops their sync.
- `serializer.rs` converts between project folders and Yjs documents.
- `importer/` builds a design system from a local repository.
- `importer/native_build.rs` runs the build driver.

## Known limits

- Sign-in tokens are stored as plain text, not in the system keychain.
- If you edit offline, edits merge when you reconnect, but there is no record
  of what merged.
