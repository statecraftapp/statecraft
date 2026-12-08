# statecraft — Rust daemon (Phase 2)

Rust port of the Phase-1 Node spike (`daemon-spike/`). Same folder-per-project
format, same Convex/Yjs pipe, same auth file — just written to be the
long-term base for the Tauri tray app in Phase 3.

- Yjs runs via the `yrs` crate (wire-compatible with Y.js).
- Sync is **HTTP polling** every 2s.
- String → Y.Text diffs go through the `similar` crate.
- On-disk layout is workspace-nested: each project lives under
  `<workspace-slug>/<project-slug>/` with `project.json`, `transitions.json`,
  `states/*.jsx`, `states/_order.json`, …. Every frame is a state in
  `states/`; a draft/sketch is just a frame you leave out of
  `transitions.json` (the old separate `canvas/` folder was removed in the
  frame unification). Workspace-scoped design systems land
  at `<workspace-slug>/_design-systems/*.yaml`. Older flat layouts (projects
  directly under the sync root, design systems under
  `_workspace/<slug>/design-systems/`) are migrated in place on the next run.
- State dir depends on the build variant: `~/.statecraft/` for prod,
  `~/.statecraft-dev/` for dev. On first launch each variant migrates
  the legacy `~/.statecraft-spike/` dir (used by earlier builds and the
  Node spike) **only if** the stored `deploymentUrl` matches its own
  URL, so prod and dev installs can coexist without stealing each
  other's tokens. See `daemon/tray/README.md` for the full matrix.

## Two poll cadences

The daemon runs two independent polling loops against Convex:

- **Per-project Yjs poll (~2s)** — inside every running `SyncEngine`. Pulls
  new `yjsUpdates` rows for its project and applies them to the local Y.Doc;
  drives the "edits round-trip within 2s" experience.
- **Workspace/project discovery (~30s)** — one process-wide loop that calls
  `list_accessible_projects` and reconciles the running engine pool against
  the result. Picks up **new workspaces and projects** that have appeared on
  Convex since the last tick — whether created in the browser, the desktop
  app, or via the CLI's CRUD verbs (`statecraft workspace create`,
  `project create`, `design-system create`) — without a daemon restart. Adds
  engines + folders for newcomers; stops engines and **archives the on-disk
  folder** for any project/workspace that disappears from the accessible set —
  whether deleted in the browser, un-shared, or removed from a workspace.
  Unchanged engines are left alone, preserving Yjs state, in-flight flushes,
  and the user's presence badge.

  Archiving moves the folder under `<sync-root>/_archived/` with a UTC
  timestamp suffix (project → `_archived/<ws-slug>/<proj-slug>-<stamp>/`,
  whole workspace → `_archived/<ws-slug>-<stamp>/`) rather than deleting it,
  so nothing is ever truly lost and a re-shared project is recoverable. The
  daemon can't cheaply tell a true deletion from lost access — both vanish
  from `list_accessible_projects` / `list_my_workspaces` — so it archives in
  all of these cases to keep the folder a faithful mirror of what the user can
  see; because the move is non-destructive, an over-eager archive is harmless.
  As a guard against a buggy-but-successful empty fetch, archiving is
  suppressed on any tick where the fetch returns zero projects **and** zero
  workspaces while engines were previously live (engines still stop; folders
  stay put until a confirmed non-empty reconcile).

The tray surfaces a manual refresh icon next to the "Sync folder" label. The
CLI's `statecraft sync` runs the same discovery/reconcile loop on a ~30s
interval (in addition to re-running discovery on each invocation), so it
archives removed folders with identical semantics.

## Build

```
cd daemon
cargo build --release
```

Binary lands at `daemon/target/release/statecraft`.

## Use

```
# Login — opens a browser against the build's default deployment
./target/release/statecraft login

# …or against a specific deployment. `--site-url` is required with `--url`:
# the sign-in page mints its ticket on its OWN backend, so the pair has to match.
./target/release/statecraft login \
    --url https://<deployment>.convex.cloud \
    --site-url https://<editor-host>

# …or headless (no browser): password flow.
STATECRAFT_PASSWORD=… ./target/release/statecraft login --email you@example.com

# Sync a folder
./target/release/statecraft sync ~/statecraft-local
```

Leave it running. Edit `.jsx` files in Cursor / with Claude Code; changes
propagate to the browser within ~2s (poll interval) + the flush batching
window.

## Subcommands

- `login` / `logout` — auth session
- `sync <folder>` — continuous folder ↔ workspace sync
- `import [path]` — bring a design system in from a local repo. See
  [`docs/import.md`](docs/import.md) for the full CLI + wizard reference.
- `reimport <slug>` — re-run scan + build against an existing design
  system, preserving its row id so any projects referencing it keep
  working. Same flag surface as `import` minus `--name` and `--yes`.
- `list-workspaces` — print workspace ids accessible to the signed-in user

## Layout

```
daemon/
  core/              cargo library crate — all sync logic
    src/
      lib.rs
      convex_client.rs   HTTP POST /api/{query,mutation,action} wrapper
      auth.rs            token persistence (file for now)
      yjs_schema.rs      Y.Doc structure helpers (mirrors src/collab/yjsSchema.ts)
      serializer.rs      folder ↔ Y.Doc with atomic writes + char-diff
      watcher.rs         notify-debouncer-full per project folder
      sync_engine.rs     per-project poll + flush + disk-write loops
  cli/               cargo bin crate — thin CLI
    src/main.rs
```

The Tauri shell in Phase 3 will depend on `core/` and replace `cli/` as the
user-facing entry point.

## Read-only workspaces

When a workspace's owner is not on Pro and their 30-day trial has ended,
Convex rejects all yjs writes for that workspace. On engine start the
tray queries `billing/queries:getWorkspaceWritabilityForCurrentUser`
per unique workspace and flags the affected ones in `StatusSnapshot`;
SettingsView renders a **Read-only** badge instead of **Live**. The
sync engine itself still attempts pushes and logs the rejection per
retry — graceful pause is a todo.

## Known gaps vs. the plan (carried over from Phase 1)

- ~~No compaction~~ — CLOSED (issue #266). Compaction is server-side now
  (`convex/yjsCompaction.ts`) and runs regardless of who is attached, so the
  daemon needs no compaction code of its own. It merges a bounded window of
  updates into that window's OLDEST row in place and deletes the rest, which
  keeps `_creationTime` and creation order intact — so the daemon's `since`
  watermark keeps its place instead of re-downloading a snapshot after every
  compaction. The browser compactor this note referred to was deleted: it was
  gated on the tab being solo, and it counted the daemon as a collaborator, so
  it never ran for any synced project.
- No offline-divergence snapshot flow — relies on Yjs's commutative merge,
  which is correct but produces no visible audit trail.
- `projects.body` seed migration not implemented. If a project has no
  `yjsUpdates` rows yet (never opened in browser since the Yjs migration),
  the daemon will render it as empty. Open the project in the browser once
  to seed, then the daemon sees the content.
- Plaintext token in the build-specific state dir's `auth.json`
  (`~/.statecraft/` or `~/.statecraft-dev/`). Keychain in Phase 3.
- Single-flavor error recovery: if a poll/push call fails the loop warns
  and retries; no backoff, no offline queueing.

## Verification

End-to-end against the dev Convex deployment — same 6 steps as the Node
spike's `daemon-spike/README.md` checklist, substituting the Rust binary.
