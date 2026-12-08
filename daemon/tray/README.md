# Statecraft tray (Phase 3)

Tauri 2 menu-bar app wrapping `daemon/core/`. macOS only for v0. Uses a
React + Radix Themes frontend for the login / settings window, and a native
tray menu for status + quick actions.

## Layout

```
daemon/tray/
  package.json              React + Radix + Vite frontend
  vite.config.ts
  tsconfig.json
  index.html
  src/                      React source
    main.tsx                Theme wrapper + mount
    App.tsx                 Root: polls get_status, routes Login vs Settings
    LoginView.tsx           Email/password form → login command
    SettingsView.tsx        Folder picker + project list + sign-out
    api.ts                  Tauri invoke() wrappers + dialog helper
  src-tauri/                Rust backend
    Cargo.toml
    tauri.conf.json         Hidden main window, accessory app, DMG bundle
    build.rs
    icons/                  Generated via `cargo tauri icon icons/icon.png -o icons`
    capabilities/default.json  Permissions the frontend can invoke
    src/
      main.rs               Tauri setup: tray icon, activation policy, bootstrap + discovery loop
      state.rs              AppState: auth, folder, engines, watchers, reconcile_projects
      commands.rs           IPC handlers (incl. refresh_projects)
      tray.rs               Dynamic tray menu builder
```

## Picking up new workspaces

Newly-created workspaces and projects surface on disk automatically. A
background loop spawned once at app startup calls `reconcile_projects()`
every 30s: it diffs the running engine pool against Convex's
`list_accessible_projects` and **adds engines + folders for newcomers,
stops engines for revoked access**, and leaves unchanged projects alone
(Yjs state and presence are preserved). So creating a workspace in the
browser and waiting ≤30s is enough; no tray restart needed.

The "Sync folder" row in Settings has a small circular-arrow icon button
on the right that forces an immediate reconcile, for the impatient case.
It's a pure-UX accelerator — the backend invariants are the same either
way, and the `reconcile_projects` mutex serialises manual + background
calls so they can't race.

`start_engines` (used on login and folder change) is now just
`stop_all → reconcile_projects`; the clean-slate and incremental paths
share one code path.

## Dev workflow

```
cd daemon/tray
npm install

# from daemon/tray, runs Vite + tauri dev concurrently
cargo tauri dev
```

First launch: app appears as a menu-bar icon (no Dock entry — it's an
Accessory-policy app). Click the icon to see the tray menu; choose
**Settings…** to open the React window for login + folder picker.

`cargo tauri dev` hot-reloads both the Rust backend (restart on file save)
and the React frontend (HMR via Vite).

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

Each script builds the CLI with the matching `dev` cargo feature first,
then runs `cargo tauri build`. The dev variant uses
`src-tauri/tauri.dev.conf.json` for its product name and bundle
identifier.

Produces (release):
- `daemon/target/release/bundle/macos/Statecraft.app`
  - `Contents/MacOS/statecraft-tray` — the tray binary
  - `Contents/Resources/statecraft` — the bundled CLI
- `daemon/target/release/bundle/dmg/Statecraft_<version>_aarch64.dmg`

Produces (dev):
- `daemon/target/release/bundle/macos/Statecraft Dev.app`
- `daemon/target/release/bundle/dmg/Statecraft Dev_<version>_aarch64.dmg`

For hot-reload development, `npm run tauri:dev:dev` is the
`cargo tauri dev` equivalent.

Both are **unsigned** for v0 — Gatekeeper will refuse to open them on
someone else's machine without `xattr -d com.apple.quarantine`. Code
signing + notarization come in a later phase.

### CLI inside the bundle

After installing the `.app`, the CLI is reachable at:

```
/Applications/Statecraft.app/Contents/Resources/statecraft
```

Users typically add an alias to their shell RC (`alias statecraft=…`)
or symlink into `/usr/local/bin`. See
[`../docs/import.md`](../docs/import.md#getting-the-cli-on-your-path)
for the exact commands.

## Auth + settings storage

Each build variant isolates its state under its own directory:

- **Prod** — `~/.statecraft/` (`auth.json`, `session.txt`, `settings.json`)
- **Dev** — `~/.statecraft-dev/`

The CLI bundled inside each `.app` matches — the prod CLI reads/writes
prod state, the dev CLI reads/writes dev state. Install both `.app`s
side by side and they'll never clobber each other.

On first launch each variant does a one-time migration from the legacy
`~/.statecraft-spike/` directory used by earlier builds, **only if** the
stored `deploymentUrl` there matches the build's compile-time URL.
That's the guard that prevents a dev build from inheriting prod tokens
or vice versa; the legacy directory is then left in place as a safety
net.

Keychain migration (instead of plaintext JSON) is task #29.

## Convex deployment

The login screen does not ask for a deployment URL. With no deployment
saved in settings, both variants use the one-machine stack
(`http://127.0.0.1:3290`, `DEFAULT_CONVEX_URL` in
`daemon/core/src/build_info.rs`). A team server is chosen with
`statecraft login --server`.

## Settings storage

Sync folder path is stored at `~/.statecraft-spike/settings.json`. The tray
loads it on startup and auto-spawns engines if authenticated.

## Design systems panel + Add wizard

The Settings view shows a **Design systems** panel listing every
`kind: live` design system registered on this machine, with live
build status (Building / Live / Failed / Foreign-publish), framework
chip, repo path, and a kebab menu (Open _status.md / yaml / sidecar /
repo, or Unregister). Failed rows expand inline with classified
remediation buttons (Set install-cwd…, Use workspace root, Switch
package manager, Skip install, Restart tray) wired through the
`update_local_source` / `unregister_local_source` Tauri commands.

The **Add a design system…** wizard (`src/LocalSourceWizard.tsx`)
opens from three places: the panel's `[+ Add…]` button, an "Add a
design system…" item in the macOS menubar dropdown, and a one-shot
onboarding banner shown to first-run users with zero local DSes
registered. Five steps: pick (repo + workspace + framework + slug +
name) → configure (main entry file with pre-fill shortcut chips +
optional collapsed wrapper component + collapsed "Advanced options"
panel: install-config, SCSS shared, Vite aliases, **CSS-in-JS engine
select** with conditional `panda.config.*` `FileField`, and Tailwind
setup) → creating → done / error. The CSS-engine select is filtered
by project framework — Vue projects don't see Compiled / Pigment CSS
/ StyleX. Calls the same `local_source::init::init_local` core fn
the CLI's `statecraft live register` uses; same validation rules, sidecar
+ registry + Convex writes.
