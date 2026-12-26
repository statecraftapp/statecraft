# Architecture

This document describes the high-level structure of Statecraft, the runtime
processes that compose it, and where to look when making changes.

## System overview

Statecraft runs the same core stack in two modes:

- **Local mode (`statecraft local start` / macOS desktop app):** single-user,
  loopback-only (`127.0.0.1`), authenticated with a per-install secret. Projects
  sync bidirectionally to plain files under `~/Statecraft`.
- **Team server mode (`stack.mjs --server` / Docker):** multi-user, invite-only
  server behind a single `PORT` (default `8080`) that routes traffic by `Host`
  header across two origins: `editor.<domain>` and `canvas.<domain>`.

```text
                        ┌────────────────────────────────────┐
                        │  Browser / Desktop WebView         │
                        │                                    │
                        │  editor.<domain>   canvas.<domain> │
                        │  (auth session)    (untrusted UI)  │
                        │        └──── MessageChannel ────┘  │
                        └─────────┬─────────────────┬────────┘
                                  │ HTTP + WS       │ static + bundles
                        ┌─────────▼─────────────────▼────────┐
                        │  stack.mjs (launcher & HTTP router) │
                        ├────────────────────────────────────┤
                        │  MIT SQLite + HTTP/WS Backend      │
                        │  (server/runtime/ + backend/)       │
                        │  • node:sqlite WAL database        │
                        │  • Reactive WS (/api/sync)         │
                        │  • Binary Yjs rooms (/api/yjs/:id) │
                        ├─────────────────┬──────────────────┤
                        │ journey-worker  │ folder-relay     │
                        │ (AI runs, git,  │ (team-server     │
                        │  render checks) │  local folders)  │
                        └────────┬────────┴──────────────────┘
                                 │ shells out / local sync
                        ┌────────▼───────────────────────────┐
                        │  statecraft CLI & sync daemon      │
                        │  (daemon/: Rust + yrs + MCP)       │
                        │  • ~/Statecraft <-> Yjs sync       │
                        │  • Design-system builds & dev srv  │
                        │  • `statecraft mcp` stdio server   │
                        └────────────────────────────────────┘
```

## Runtime components

| Component | Location | Responsibility |
| --- | --- | --- |
| Editor SPA | [`src/`](./src) | React UI, workspace/project navigation, inspector, code editor, Yjs client, auth |
| Sandboxed Canvas | [`src/canvas/`](./src/canvas), [`src/bridge/`](./src/bridge) | Separate Vite bundle mounted on `canvas.<domain>` (no auth cookies/tokens); communicates with the editor exclusively over `MessageChannel` |
| MIT SQLite Backend | [`server/runtime/`](./server/runtime), [`server/auth/`](./server/auth) | Embedded HTTP/WS server backed by `node:sqlite` (WAL MVCC), reactive query invalidation, binary Yjs room coordinator, file storage, and JWT/OAuth auth |
| Backend Functions & Schema | [`backend/`](./backend) | Table schema, queries, mutations, actions, HTTP routes, and domain logic executed by `server/runtime/` |
| Agent Worker | [`services/journey-worker/`](./services/journey-worker) | Executes queued agent runs (imports, handoffs, Trace, Figma import, PR previews), LLM tool loops, and headless render checks |
| Build Driver | [`services/build-driver/`](./services/build-driver) | Drives a repository's own bundler (`vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `nuxt`, `astro`, `rollup`, `tsup`, `tsdown`) and live dev servers |
| Folder Relay | [`services/relay/`](./services/relay) | WebSocket relay connecting a team-server worker to a local folder served by `statecraft` |
| Rust CLI, Daemon & Tray | [`daemon/`](./daemon) | Workspace with `core` (`statecraft-sync-core`), `cli` (`statecraft`), and `tray` (macOS Tauri app): bidirectional `~/Statecraft` sync via `yrs`, MCP server, and design-system build orchestration |
| Launcher & Bundler | [`scripts/local/stack.mjs`](./scripts/local/stack.mjs), [`scripts/local/build.mjs`](./scripts/local/build.mjs) | Builds `dist-local/` and supervises backend, worker, relay, static servers, and optional local sync |
| Browser Extension | [`extension/`](./extension) | Chrome and Firefox extension for capturing web pages into Trace |

## Embedded MIT SQLite backend (`server/runtime/` + `backend/`)

Statecraft runs on an embedded, MIT-licensed `node:sqlite` engine in
[`server/runtime/`](./server/runtime) with zero external database dependency:

- [`server/runtime/sqliteEngine.ts`](./server/runtime/sqliteEngine.ts) executes
  the queries, mutations, actions, and schema defined in [`backend/`](./backend)
  against SQLite in WAL mode, tracking `ReadSet`/`WriteSet` keys for reactive
  WebSocket subscriptions.
- [`server/runtime/httpServer.ts`](./server/runtime/httpServer.ts) serves RPCs
  (`/api/query`, `/api/mutation`, `/api/action`), custom HTTP routes
  (`backend/http.ts`), blob storage, and multiplexed `/api/sync` subscriptions.
- [`server/runtime/ydocRooms.ts`](./server/runtime/ydocRooms.ts) coordinates
  binary Yjs v1 rooms (`/api/yjs/:projectId`) in memory and coalesces updates
  into `yjsUpdates` rows.
- [`server/runtime/codegen.mjs`](./server/runtime/codegen.mjs) generates
  `backend/_generated/` completely offline.

## Cross-origin security boundary

User design-system bundles and state JSX/Vue expressions execute arbitrary
JavaScript. Statecraft isolates them from editor credentials by enforcing two
distinct origins:

- **Editor origin** (`editor.localhost:6310` locally, `editor.<domain>` in
  production): holds the session token and talks to the backend API.
- **Canvas origin** (`canvas.localhost:6311` locally, `canvas.<domain>` in
  production): renders the infinite canvas, component palette tiles, and
  single-frame previews with no auth session. In-app Play mode runs on the
  editor origin with a canvas iframe; public `/p/...` share links run on
  `canvas.<domain>` in production and `play.localhost:6310` in local mode.

In Docker team-server deployments, repository installs and bundler processes run
as per-workspace unprivileged Linux users (`build-20000`–`build-21999`), separate
from `statecraft-worker` (`1500`) and `statecraft-relay` (`1501`). See
[`SECURITY.md`](./SECURITY.md) for the full threat model.

## Data flow and collaboration

1. **Project documents** live as Yjs CRDTs (`src/collab/yjsSchema.ts` in the
   browser, `backend/yjsSchema.ts` on the server, `daemon/core/src/yjs_schema.rs`
   in Rust via `yrs`).
2. **Real-time edits** stream over `/api/yjs/:projectId` to `YDocRoomManager`,
   which broadcasts deltas to connected browser tabs and sync daemons and
   flushes compacted updates to SQLite.
3. **Plain-file sync** (`daemon/core/src/project_files.rs`,
   `daemon/core/src/sync_engine.rs`, and `daemon/core/src/watcher.rs`) projects
   each project's `Y.Doc` to `~/Statecraft/<workspace>/<project>/`
   (`project.json`, `transitions.json`, `states/_order.json`,
   `states/*.jsx|*.vue`, `stickyNotes.json`, `comments.json`, `snapshots.json`,
   and `_status.md`) and watches disk edits via `notify`.

## Where to look for common changes

- **Canvas rendering, pan/zoom, or frame host:** `src/canvas/`, `src/components/frameHost/`, `src/bridge/`
- **Editor UI, inspector, or routes:** `src/components/`, `src/routes/`, `src/store/`
- **Design-system YAML schema & peer shims:** `src/adapters/yamlSchema.ts`, `src/adapters/hostPeers.ts`
- **Bundler adapters (Vite, Webpack, Next, Nuxt, etc.):** `services/build-driver/src/adapters/`
- **State JSX/Vue static validation:** `scripts/stateValidatorCore.ts`
- **Backend tables & RPC endpoints:** `backend/schema.ts`, `backend/*.ts`
- **SQLite engine, auth, or Yjs rooms:** `server/runtime/`, `server/auth/`
- **Server-side AI agent runs & LLM providers:** `services/journey-worker/src/`
- **CLI subcommands & MCP server:** `daemon/cli/src/`
- **File sync, local builds, and Tauri app:** `daemon/core/src/`, `daemon/tray/`
