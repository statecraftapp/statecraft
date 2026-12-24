// Typed editor-side bridge to the native daemon commands (issue #221).
//
// This is the mirror of the tray app's `daemon/tray/src/api.ts`, moved into
// the editor now that the editor itself runs inside the desktop shell. Every
// call goes through `@tauri-apps/api`, dynamically imported so the web bundle
// tree-shakes it out. Callers must still gate on `isDesktop()` (see
// `desktop.ts`) since these reject/throw in a browser.
//
// Surface: the OAuth-relay + daemon-provisioning auth glue, `get_status`, and
// (Phase 2, issue #221) the sync-folder / CLI / local-design-system commands
// that fold the native management panels into the editor.

import type { UnlistenFn } from '@tauri-apps/api/event'
import type {
  CliInstallStatus,
  ImportedProject,
  LiveDsRow,
  LiveInitResult,
  LocalAgentRunSnapshot,
  LocalUnregisterResult,
  McpSetupStatus,
  ProjectFolder,
  SetupCommandRun,
  SetupCommandTarget,
} from './desktopTypes'

/**
 * Thrown when the Mac app does not have a command the editor calls. The editor
 * comes from the server, so a server on version 3 can run inside a Mac app on
 * version 2, which lacks the newer commands.
 */
export class DesktopAppOutdatedError extends Error {
  constructor(cmd: string) {
    super('Update the Statecraft Mac app to version 3 to do this.')
    this.name = 'DesktopAppOutdatedError'
    this.command = cmd
  }
  readonly command: string
}

/** True when Tauri refused `cmd` because the app does not have it. */
function isMissingCommand(err: unknown, cmd: string): boolean {
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : ''
  return text.includes(cmd) && /not found/i.test(text)
}

async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    return await invoke<T>(cmd, args)
  } catch (err) {
    if (isMissingCommand(err, cmd)) throw new DesktopAppOutdatedError(cmd)
    throw err
  }
}

async function tauriListen<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  const { listen } = await import('@tauri-apps/api/event')
  return listen<T>(event, (e) => handler(e.payload))
}

// --- PKCE ---------------------------------------------------------------
// Mirrors the Rust `random_token` (32 random bytes, base64url) and
// `pkce_challenge` (base64url(sha256(verifier))), and the server's
// `desktopAuth.consumeTicket` verifier check. Keep the three in sync.

function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return base64url(bytes)
}

async function sha256Base64url(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return base64url(new Uint8Array(buf))
}

export interface Pkce {
  /** Anti-replay nonce echoed through the browser round-trip. */
  state: string
  /** Secret the webview keeps; proves possession when redeeming the ticket. */
  codeVerifier: string
  /** `sha256(codeVerifier)` handed to the browser + `mintTicket`. */
  challenge: string
}

export async function makePkce(): Promise<Pkce> {
  const state = randomToken()
  const codeVerifier = randomToken()
  const challenge = await sha256Base64url(codeVerifier)
  return { state, codeVerifier, challenge }
}

// --- Daemon status ------------------------------------------------------

/** Subset of the Rust `StatusSnapshot` the editor cares about today: the live
 * in-process view, read over the Tauri `get_status` command.
 *
 * Not to be confused with Rust's `daemon_status::DaemonStatus`, which is the
 * heartbeat file the tray writes to disk for the CLI to read. Same idea over
 * two transports, because this one needs the tray's own webview and that one
 * has to work from a separate process. */
export interface DaemonStatus {
  signed_in: boolean
  email_hint: string | null
  folder: string | null
  projects: unknown[]
  auth_expired: boolean
  /** False between a sign-in / folder change and the first reconcile
   * completing. `choose_folder` reconciles in the background, so a fresh
   * folder returns with this false; the UI shows "Setting up sync…" and
   * polls until it flips true. */
  projects_loaded: boolean
  /** How far through startup the daemon is. Absent from a tray older than
   * 3.6.3. `starting` means the design-system watchers aren't up yet, so a
   * `live build` would not be heard. `watching` means they are up and projects
   * are still materialising, which is most of a long startup. */
  startup?:
    | { phase: 'starting' }
    | { phase: 'watching'; done: number; total: number }
    | { phase: 'ready' }
  /** Most recent reconcile error, or null on success / before the first
   * attempt. */
  projects_error: string | null
  /** Present in browser local mode: whether `statecraft sync --local` has a
   * live heartbeat on this machine. */
  sync_process_running?: boolean
  /** Present in browser local mode: path of the `statecraft` CLI binary. */
  cli_path?: string | null
}

export function getDaemonStatus(): Promise<DaemonStatus> {
  return tauriInvoke<DaemonStatus>('get_status')
}


// --- System browser -----------------------------------------------------

/** Open an external URL in the user's default system browser. The WKWebView
 * silently swallows `window.open` popups (no navigation event fires, so even
 * the nav guard can't redirect them), so desktop callers gate on `isDesktop()`
 * and route cross-origin links (e.g. the Play viewer on `play.*`) through
 * this native `open_external_url` command instead. */
export function openExternalUrl(url: string): Promise<void> {
  return tauriInvoke<void>('open_external_url', { url })
}

// --- OAuth relay (webview is the redeemer) ------------------------------

/** Open the system browser to `/auth/desktop` for a webview-driven OAuth
 * sign-in. The daemon builds the URL from its compile-time site + deep-link
 * scheme; we only pass the PKCE `state` + `challenge` we generated. */
export function openOauthHandoff(state: string, challenge: string): Promise<void> {
  return tauriInvoke<void>('open_oauth_handoff', { state, challenge })
}

/** Subscribe to the `oauth-ticket` relay the daemon emits after the browser
 * round-trip. Register this before calling {@link openOauthHandoff} so the
 * event can't be missed. Returns the unlisten fn. */
export function onOauthTicket(
  handler: (payload: { ticket: string; state: string }) => void,
): Promise<UnlistenFn> {
  return tauriListen<{ ticket: string; state: string }>('oauth-ticket', handler)
}

// --- Daemon session provisioning (browser-free) -------------------------

/** Ask the daemon to start provisioning its own session. Returns the PKCE
 * challenge the webview mints a `desktop-ticket` against (with its authed
 * Backend client). */
export function beginDaemonProvision(): Promise<{ challenge: string }> {
  return tauriInvoke<{ challenge: string }>('begin_daemon_provision')
}

/** Hand the minted ticket back to the daemon, which redeems it against the
 * verifier it stashed, mints its session, and starts syncing. Resolves to
 * the fresh daemon status. */
export function completeDaemonProvision(ticket: string): Promise<DaemonStatus> {
  return tauriInvoke<DaemonStatus>('complete_daemon_provision', { ticket })
}

/** Sign the daemon session out (unified sign-out companion to the editor's
 * `signOut()`). */
export function daemonLogout(): Promise<DaemonStatus> {
  return tauriInvoke<DaemonStatus>('logout')
}

/** Navigate the desktop window to the "Join a team server" screen from inside
 * the local editor. */
export function showJoinTeamServer(): Promise<void> {
  return tauriInvoke<void>('show_join_team_server')
}

// --- Native pickers (dialog plugin) -------------------------------------
// The editor origin has `dialog:allow-open` granted (remote.json), so the
// dialog plugin's `open` works from the webview. Dynamic-imported so the web
// bundle tree-shakes it out. Returns the chosen path, or null on cancel.

async function openDialogPath(
  opts: Record<string, unknown>,
): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open(opts)
  if (!selected) return null
  return Array.isArray(selected) ? (selected[0] ?? null) : (selected as string)
}

/** Pick a directory to use as the daemon's sync folder. */
export function pickSyncFolder(): Promise<string | null> {
  return openDialogPath({
    directory: true,
    multiple: false,
    title: 'Choose Statecraft sync folder',
  })
}

/** Pick a local folder (a checked-out repo) to import a journey from without a
 * GitHub grant (issue #223). Desktop-only, since the web editor can't reach
 * disk.
 *
 * Unlike the other pickers this goes through a daemon command rather than the
 * dialog plugin: the daemon opens the native picker itself and records the
 * choice as the only root it will serve for a folder import. That keeps the
 * decision about which folder is served to the worker inside the daemon, so a
 * compromised editor origin cannot pass `start_folder_import_serve` an arbitrary
 * path such as `/` or `$HOME`. Returns the canonical path, or null on cancel. */
export function pickImportFolder(): Promise<string | null> {
  return tauriInvoke<string | null>('pick_import_folder')
}

export function listProjectFolders(): Promise<ProjectFolder[]> {
  return tauriInvoke<ProjectFolder[]>('list_project_folders')
}

/** Reads only a folder in the sync folder, or one from `pickImportFolder`. */
export function readProjectFolder(path: string): Promise<ImportedProject> {
  return tauriInvoke<ImportedProject>('read_project_folder', { path })
}

export function projectFolderImported(path: string): Promise<void> {
  return tauriInvoke<void>('project_folder_imported', { path })
}

/** Pick a `statecraft.yaml` to register as a local design system. */
export function pickManifestFile(): Promise<string | null> {
  return openDialogPath({
    directory: false,
    multiple: false,
    title: 'Choose a statecraft.yaml',
    filters: [{ name: 'Statecraft manifest', extensions: ['yaml', 'yml'] }],
  })
}

// --- Sync folder --------------------------------------------------------

/** Set the sync folder + (re)start engines. Returns the fresh daemon status. */
export function chooseFolder(path: string): Promise<DaemonStatus> {
  return tauriInvoke<DaemonStatus>('choose_folder', { path })
}

/** Reveal the sync folder in Finder. */
export function openFolder(path: string): Promise<void> {
  return tauriInvoke<void>('open_folder', { path })
}

// --- Folder import (issue #223) -----------------------------------------

/** Start serving a locally-picked folder's files to the import worker for
 * `runId`. The editor creates the `kind:'folder'` run via Backend first, then
 * hands the run id + the local path here, so the path never leaves the machine.
 * The daemon authorizes a rendezvous secret, dials the relay, and answers the
 * worker's reads under its deny-list/confinement guard. Resolves as soon as the
 * serve loop is spawned; the run route shows live progress.
 *
 * `runKind` selects the run table: `'journey'` (default) or `'designSystem'`. */
export function startFolderImportServe(args: {
  runId: string
  runKind?: 'journey' | 'designSystem'
  path: string
}): Promise<void> {
  return tauriInvoke<void>('start_folder_import_serve', {
    runId: args.runId,
    runKind: args.runKind ?? 'journey',
    path: args.path,
  })
}

/** Re-serve a folder for a run we already served this session, without a
 * re-pick (DS-import publish step, issue #223: the real publish runs in a
 * separate later worker that needs the tree again). Returns `'served'` on
 * success, or `'needs-repick'` when this session has no remembered path (e.g.
 * the app was restarted) so the caller can fall back to pick + start. */
export async function resumeFolderImportServe(
  runId: string,
  runKind: 'journey' | 'designSystem' = 'designSystem',
): Promise<'served' | 'needs-repick'> {
  try {
    await tauriInvoke<void>('resume_folder_import_serve', { runId, runKind })
    return 'served'
  } catch (err) {
    if (String(err).includes('NEEDS_REPICK')) return 'needs-repick'
    throw err
  }
}

// --- Folder-bound design systems (issue #244) ---------------------------

/** The local checkout bound to a folder-imported design system on this machine. */
export interface FolderBinding {
  root: string
  label: string
  manifestPath: string
}

/** Which run table a folder serve is for. Must match the Rust `match` in
 * `backend_client.rs:authorize_folder_serve`, which errors on anything else
 * rather than silently defaulting. */
export type FolderRunKind =
  | 'journey'
  | 'designSystem'
  | 'componentImport'
  | 'designSystemPreview'

/** Durably record which local folder a folder-imported design system came from,
 * so a component-edit or preview run created days later can serve it without a
 * re-pick (issue #244).
 *
 * Pass `runId` and the daemon resolves the folder from its own session map, so
 * the editor never holds or passes a filesystem path, as #223 requires. Pass
 * `path` (from `pickImportFolder`) for the explicit "Locate folder…" fallback,
 * when the system was imported on another machine or before this existed.
 *
 * Call the `runId` form right after a folder DS-import publish succeeds. That is
 * the only moment when both the local path and the resulting `designSystemId`
 * are known on this machine. Returns 'needs-repick' when neither resolves. */
export async function bindDesignSystemFolder(args: {
  workspaceId: string
  designSystemId: string
  /** Repo-relative manifest path, when known. Usually absent for a brownfield
   * folder import: the manifest is generated on the worker's copy of the tree,
   * so the user's own folder never receives one. */
  manifestPath?: string
  runId?: string
  path?: string
}): Promise<'bound' | 'needs-repick'> {
  try {
    await tauriInvoke<void>('bind_design_system_folder', {
      workspaceId: args.workspaceId,
      designSystemId: args.designSystemId,
      manifestPath: args.manifestPath ?? '',
      runId: args.runId ?? null,
      path: args.path ?? null,
    })
    return 'bound'
  } catch (err) {
    if (String(err).includes('NEEDS_REPICK')) return 'needs-repick'
    throw err
  }
}

/** The folder bound to `designSystemId` here, or null when there is none:
 * never bound on this machine, bound on another, or the repo has since moved.
 * Null is the cue to offer "Locate folder…" rather than starting a run that
 * could only fail to connect. */
export function resolveDesignSystemFolder(
  designSystemId: string,
): Promise<FolderBinding | null> {
  return tauriInvoke<FolderBinding | null>('resolve_design_system_folder', {
    designSystemId,
  })
}

/** Serve the folder bound to `designSystemId` for a new run. The durable
 * sibling of `resumeFolderImportServe`: that one resolves runId → path from
 * this session's memory, while this one resolves designSystemId → path from
 * the on-disk registry. Only the registry works for a run created after a
 * restart. Returns 'needs-repick' when no usable binding exists. */
export async function serveFolderForDesignSystem(args: {
  designSystemId: string
  runId: string
  runKind: FolderRunKind
}): Promise<'served' | 'needs-repick'> {
  try {
    await tauriInvoke<void>('serve_folder_for_design_system', {
      designSystemId: args.designSystemId,
      runId: args.runId,
      runKind: args.runKind,
    })
    return 'served'
  } catch (err) {
    if (String(err).includes('NEEDS_REPICK')) return 'needs-repick'
    throw err
  }
}

/** Serve a bound folder in apply mode so a handoff run can write its verified
 * change back into the user's working tree (issue #244).
 *
 * The daemon shows a native, non-suppressible confirmation listing the files
 * before anything is written. This call only puts the folder at the relay. One
 * apply-mode session serves the whole run: the worker connects once to
 * materialize the tree and again, later, to apply. */
export async function startComponentApply(args: {
  designSystemId: string
  runId: string
}): Promise<'serving' | 'needs-repick'> {
  try {
    // No write scope is sent. The daemon derives it from the repo's own
    // manifest, on the user's machine; a scope passed from here would be the
    // agent's side authorising itself. Do not reinstate the old `allowedPrefixes`
    // argument: it was documented as advisory but was the real scope, and
    // nobody set it, so every apply was denied.
    await tauriInvoke<void>('start_component_apply', {
      designSystemId: args.designSystemId,
      runId: args.runId,
    })
    return 'serving'
  } catch (err) {
    if (String(err).includes('NEEDS_REPICK')) return 'needs-repick'
    throw err
  }
}

/** Reveal a file/dir in Finder (used for `_status.md`, repo roots). */
export function revealInFinder(path: string): Promise<void> {
  return tauriInvoke<void>('reveal_in_finder', { path })
}

// --- CLI install --------------------------------------------------------

export function cliInstallStatus(): Promise<CliInstallStatus> {
  return tauriInvoke<CliInstallStatus>('cli_install_status')
}
export function installCli(): Promise<CliInstallStatus> {
  return tauriInvoke<CliInstallStatus>('install_cli')
}
export function uninstallCli(): Promise<CliInstallStatus> {
  return tauriInvoke<CliInstallStatus>('uninstall_cli')
}

// --- Local (kind: live) design systems ----------------------------------

export function listLiveDesignSystems(): Promise<LiveDsRow[]> {
  return tauriInvoke<LiveDsRow[]>('list_live_design_systems')
}

/** Register an existing `statecraft.yaml` as a live design system. Collects
 * no build config, because the manifest is the source of truth (#49) and the
 * daemon reads entry/framework/tailwind from it. `repoRoot` is the manifest's
 * directory (the core validates the manifest resolves inside it). */
/** The `slug:` the statecraft.yaml at `manifestPath` declares, or null. */
export function readManifestSlug(manifestPath: string): Promise<string | null> {
  return tauriInvoke<string | null>('read_manifest_slug', { manifestPath })
}

export function registerLiveManifest(args: {
  repoRoot: string
  workspaceId: string
  slug: string
  manifestPath: string
}): Promise<LiveInitResult> {
  return tauriInvoke<LiveInitResult>('register_live_manifest', args)
}

/** Nudge a rebuild of a registered live slug. Resolves to the touched path. */
export function triggerLiveBuild(
  workspaceId: string,
  slug: string,
): Promise<string> {
  return tauriInvoke<string>('trigger_live_build', { workspaceId, slug })
}

/** Run a command a build offered, after the user clicked its button. The
 * daemon checks the command against what the repo declares and refuses on a
 * team server. */
export function startSetupCommand(
  args: SetupCommandTarget & { command: string; cwd: string },
): Promise<SetupCommandRun> {
  return tauriInvoke<SetupCommandRun>('start_setup_command', args)
}

/** The command running in `cwd`, or null when none runs there. */
export function getRunningSetupCommand(cwd: string): Promise<SetupCommandRun | null> {
  return tauriInvoke<SetupCommandRun | null>('current_setup_command', { cwd })
}

/** The progress of a run from `startSetupCommand`. */
export function getSetupCommand(runId: string): Promise<SetupCommandRun | null> {
  return tauriInvoke<SetupCommandRun | null>('get_setup_command', { runId })
}

/** Stop a run from `startSetupCommand` and everything its command started.
 * Resolves with the run once it has stopped. */
export function cancelSetupCommand(runId: string): Promise<SetupCommandRun | null> {
  return tauriInvoke<SetupCommandRun | null>('cancel_setup_command', { runId })
}

export function unregisterLiveSource(
  workspaceId: string,
  slug: string,
): Promise<LocalUnregisterResult> {
  return tauriInvoke<LocalUnregisterResult>('unregister_live_source', {
    workspaceId,
    slug,
  })
}

/** Subscribe to `live-sources-changed` (payload-less; re-fetch the list on
 * fire). Returns the unlisten fn; call it on cleanup. */
export function onLiveSourcesChanged(handler: () => void): Promise<UnlistenFn> {
  return tauriListen<unknown>('live-sources-changed', () => handler())
}

// --- Coding-agent MCP registration --------------------------------------

export function mcpInstallStatus(): Promise<McpSetupStatus> {
  return tauriInvoke<McpSetupStatus>('mcp_install_status')
}

export function installMcp(client?: string): Promise<McpSetupStatus> {
  return tauriInvoke<McpSetupStatus>('install_mcp', { client: client ?? null })
}

export function changeRequestCliStatus(
  host: import('./desktopTypes').ChangeRequestHost,
): Promise<import('./desktopTypes').ChangeRequestCliStatus> {
  return tauriInvoke('change_request_cli_status', { host })
}

export function startLocalAgentImport(args: {
  client: string
  folder?: string | null
  workspaceRef?: string
  task?: import('./desktopTypes').LocalAgentTaskOptions
}): Promise<LocalAgentRunSnapshot> {
  return tauriInvoke<LocalAgentRunSnapshot>('start_local_agent_import', {
    client: args.client,
    folder: args.folder ?? null,
    workspaceRef: args.workspaceRef ?? null,
    task: args.task ?? null,
  })
}

export function getLocalAgentImport(
  runId: string,
): Promise<LocalAgentRunSnapshot | null> {
  return tauriInvoke<LocalAgentRunSnapshot | null>('get_local_agent_import', {
    runId,
  })
}

export function cancelLocalAgentImport(
  runId: string,
): Promise<LocalAgentRunSnapshot | null> {
  return tauriInvoke<LocalAgentRunSnapshot | null>(
    'cancel_local_agent_import',
    { runId },
  )
}
