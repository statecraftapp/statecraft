// Unified local-machine bridge for surfaces that manage the user's computer:
//
// - `Account → App settings` / `Local settings` (`AccountDesktopRoute`)
// - The `On this Mac` / `On this computer` live-manifest shelf (`OnThisMacDesignSystems`)
//
// In the Tauri desktop shell (`isDesktop()`), every call routes to native IPC
// (`desktopBridge.ts`). In browser local mode (`statecraft local start` /
// `npm run local`, where `isBrowserLocal()` holds), calls route to the editor's
// authenticated `/local/machine/*` endpoints (`scripts/local/lib/localApi.mjs`),
// backed by the same Rust `statecraft_sync_core` functions via `statecraft local`.

import { isDesktop } from './desktop'
import { isMacPlatform } from './platformKeys'
import * as desktop from './desktopBridge'
import type { DaemonStatus } from './desktopBridge'
import type {
  ChangeRequestCliStatus,
  ChangeRequestHost,
  CliInstallStatus,
  DetectedEditor,
  ImportedProject,
  LiveDsRow,
  LiveInitResult,
  LocalAgentActivity,
  LocalAgentPhase,
  LocalAgentRunSnapshot,
  LocalAgentRunState,
  LocalAgentWriteBack,
  LocalAgentWriteBackDecision,
  LocalAgentWriteBackFileDiff,
  LocalEditorApp,
  LocalUnregisterResult,
  McpClientStatus,
  McpSetupStatus,
  ProjectFolder,
  SetupCommandRun,
  SetupCommandTarget,
} from './desktopTypes'
import { runtimeConfig } from './runtimeConfig'
import {
  isBrowserLocal,
  localApiPost,
  pickBrowserLocalPath,
  pickImportFolder,
} from './folderImport'

export type {
  ChangeRequestCliStatus,
  ChangeRequestHost,
  DaemonStatus,
  DetectedEditor,
  LocalAgentActivity,
  LocalAgentPhase,
  LocalAgentRunSnapshot,
  LocalAgentRunState,
  LocalAgentWriteBack,
  LocalAgentWriteBackDecision,
  LocalAgentWriteBackFileDiff,
  LocalEditorApp,
  McpClientStatus,
  McpSetupStatus,
}

/** True when this editor can manage local sync folder and live `statecraft.yaml` sources. */
export function canManageLocalMachine(): boolean {
  return isDesktop() || isBrowserLocal()
}

/** Surface-appropriate settings tab label: "App settings" in the desktop app, "Local settings" in local mode, "On your computer" in a browser on a team server. */
export function localSettingsLabel(): string {
  if (isDesktop()) return 'App settings'
  return canManageLocalMachine() ? 'Local settings' : 'On your computer'
}

/** Surface-appropriate shelf heading: "On this Mac" on macOS, "On this computer" elsewhere. */
export function localMachineShelfTitle(): string {
  return isMacPlatform() ? 'On this Mac' : 'On this computer'
}

export function getDaemonStatus(): Promise<DaemonStatus> {
  if (isDesktop()) return desktop.getDaemonStatus()
  return localApiPost<DaemonStatus>('machine/status')
}

export function pickSyncFolder(): Promise<string | null> {
  if (isDesktop()) return desktop.pickSyncFolder()
  return pickBrowserLocalPath('sync-folder')
}

export function chooseFolder(path: string): Promise<DaemonStatus> {
  if (isDesktop()) return desktop.chooseFolder(path)
  return localApiPost<DaemonStatus>('machine/sync-folder', { path })
}

export async function triggerSyncNow(): Promise<DaemonStatus> {
  if (isDesktop()) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<DaemonStatus>('sync_now')
  }
  return localApiPost<DaemonStatus>('machine/sync-now')
}

/** The project folders in the sync folder. `isOffered` says which to show. */
export async function listProjectFolders(): Promise<ProjectFolder[]> {
  if (isDesktop()) return desktop.listProjectFolders()
  const { folders } = await localApiPost<{ folders: ProjectFolder[] }>('machine/project-folders')
  return folders
}

/** A project folder's content, ready for `projects.create`. */
export function readProjectFolder(path: string): Promise<ImportedProject> {
  if (isDesktop()) return desktop.readProjectFolder(path)
  return localApiPost<ImportedProject>('machine/project-folder/read', { path })
}

/** Do not offer this folder again. */
export async function projectFolderImported(path: string): Promise<void> {
  if (isDesktop()) return desktop.projectFolderImported(path)
  await localApiPost('machine/project-folder/imported', { path })
}

export async function openFolder(path: string): Promise<void> {
  if (isDesktop()) return desktop.openFolder(path)
  await localApiPost('machine/open-path', { path, reveal: false })
}

export async function revealInFinder(path: string): Promise<void> {
  if (isDesktop()) return desktop.revealInFinder(path)
  await localApiPost('machine/open-path', { path, reveal: true })
}

export async function cliInstallStatus(): Promise<CliInstallStatus> {
  if (isDesktop()) return desktop.cliInstallStatus()
  const status = await getDaemonStatus()
  return {
    targetPath: status.cli_path ?? 'statecraft',
    sourcePath: null,
    installed: Boolean(status.cli_path),
    otherTarget: null,
  }
}

export function installCli(): Promise<CliInstallStatus> {
  if (isDesktop()) return desktop.installCli()
  return Promise.reject(new Error('CLI symlink installation is managed by the macOS desktop app.'))
}

export function uninstallCli(): Promise<CliInstallStatus> {
  if (isDesktop()) return desktop.uninstallCli()
  return Promise.reject(new Error('CLI symlink removal is managed by the macOS desktop app.'))
}

export async function listLiveDesignSystems(): Promise<LiveDsRow[]> {
  if (isDesktop()) return desktop.listLiveDesignSystems()
  const { rows } = await localApiPost<{ rows: LiveDsRow[] }>('machine/live-list')
  return rows
}

export function pickManifestFile(): Promise<string | null> {
  if (isDesktop()) return desktop.pickManifestFile()
  return pickBrowserLocalPath('manifest-file')
}

/** The `slug:` the statecraft.yaml at `manifestPath` declares, or null when
 * it declares none. The page cannot read YAML, so the daemon reads it. */
export async function readManifestSlug(manifestPath: string): Promise<string | null> {
  if (isDesktop()) return desktop.readManifestSlug(manifestPath)
  const { slug } = await localApiPost<{ slug: string | null }>('machine/manifest-slug', {
    manifestPath,
  })
  return slug
}

export function registerLiveManifest(args: {
  repoRoot: string
  workspaceId: string
  slug: string
  manifestPath: string
}): Promise<LiveInitResult> {
  if (isDesktop()) return desktop.registerLiveManifest(args)
  return localApiPost<LiveInitResult>('machine/live-register', args)
}

export async function triggerLiveBuild(
  workspaceId: string,
  slug: string,
): Promise<string> {
  if (isDesktop()) return desktop.triggerLiveBuild(workspaceId, slug)
  const { touchedPath } = await localApiPost<{ touchedPath: string }>('machine/live-build', {
    workspaceId,
    slug,
  })
  return touchedPath
}

/** Whether this editor may offer to run a build's setup command: the desktop
 * app or a browser in Local mode, and never on a team server. On a team
 * server the command is shown for the user to run. */
export function canRunSetupCommands(): boolean {
  return canManageLocalMachine() && runtimeConfig().localMode
}

/** Run a command a build offered, after the user clicked its button. */
export function startSetupCommand(
  args: SetupCommandTarget & { command: string; cwd: string },
): Promise<SetupCommandRun> {
  if (isDesktop()) return desktop.startSetupCommand(args)
  return localApiPost<SetupCommandRun>('machine/setup-command/start', args)
}

/** The command running in `cwd`, or null when none runs there. A page that
 * loads while a command runs uses it to show Running and Cancel. */
export async function getRunningSetupCommand(cwd: string): Promise<SetupCommandRun | null> {
  if (isDesktop()) return desktop.getRunningSetupCommand(cwd)
  const { run } = await localApiPost<{ run: SetupCommandRun | null }>(
    'machine/setup-command/current',
    { cwd },
  )
  return run
}

/** The progress of a run from `startSetupCommand`. */
export async function getSetupCommand(runId: string): Promise<SetupCommandRun | null> {
  if (isDesktop()) return desktop.getSetupCommand(runId)
  const { run } = await localApiPost<{ run: SetupCommandRun | null }>(
    'machine/setup-command/status',
    { runId },
  )
  return run
}

/** Stop a run from `startSetupCommand` and everything its command started.
 * Resolves with the run once it has stopped. */
export async function cancelSetupCommand(runId: string): Promise<SetupCommandRun | null> {
  if (isDesktop()) return desktop.cancelSetupCommand(runId)
  const { run } = await localApiPost<{ run: SetupCommandRun | null }>(
    'machine/setup-command/cancel',
    { runId },
  )
  return run
}

export function unregisterLiveSource(
  workspaceId: string,
  slug: string,
): Promise<LocalUnregisterResult> {
  if (isDesktop()) return desktop.unregisterLiveSource(workspaceId, slug)
  return localApiPost<LocalUnregisterResult>('machine/live-unregister', {
    workspaceId,
    slug,
  })
}

export function onLiveSourcesChanged(handler: () => void): Promise<() => void> {
  if (isDesktop()) return desktop.onLiveSourcesChanged(handler)
  // In browser local mode, poll every 3s while the shelf is mounted so active
  // builds and status transitions update live without requiring a page refresh.
  const id = window.setInterval(handler, 3000)
  return Promise.resolve(() => window.clearInterval(id))
}

export function getMcpStatus(): Promise<McpSetupStatus> {
  if (isDesktop()) return desktop.mcpInstallStatus()
  return localApiPost<McpSetupStatus>('machine/mcp-status')
}

export function installMcpClient(client?: string): Promise<McpSetupStatus> {
  if (isDesktop()) return desktop.installMcp(client)
  return localApiPost<McpSetupStatus>('machine/mcp-install', { client: client ?? null })
}

/** Whether `gh` (GitHub) or `glab` (GitLab) is installed and signed in on this computer. */
export function getChangeRequestCliStatus(
  host: ChangeRequestHost,
): Promise<ChangeRequestCliStatus> {
  if (isDesktop()) return desktop.changeRequestCliStatus(host)
  return localApiPost<ChangeRequestCliStatus>('machine/change-request-cli', { host })
}

export { pickImportFolder }

export function startLocalAgentImport(args: {
  client: string
  folder?: string | null
  workspaceRef?: string
  task?: import('./desktopTypes').LocalAgentTaskOptions
}): Promise<LocalAgentRunSnapshot> {
  if (isDesktop()) return desktop.startLocalAgentImport(args)
  return localApiPost<LocalAgentRunSnapshot>('machine/agent-import/start', {
    client: args.client,
    folder: args.folder ?? null,
    workspaceRef: args.workspaceRef ?? null,
    task: args.task ?? null,
  })
}

export async function getLocalAgentImport(
  runId: string,
): Promise<LocalAgentRunSnapshot | null> {
  if (isDesktop()) return desktop.getLocalAgentImport(runId)
  const { run } = await localApiPost<{ run: LocalAgentRunSnapshot | null }>(
    'machine/agent-import/status',
    { runId },
  )
  return run
}

export async function cancelLocalAgentImport(
  runId: string,
): Promise<LocalAgentRunSnapshot | null> {
  if (isDesktop()) return desktop.cancelLocalAgentImport(runId)
  const { run } = await localApiPost<{ run: LocalAgentRunSnapshot | null }>(
    'machine/agent-import/cancel',
    { runId },
  )
  return run
}

/**
 * Whether the editor sends write-back approval directly over HTTP.
 * In desktop mode, clicking "Write changes" triggers a native OS confirmation
 * dialog via `requestDesktopWriteBackConfirm` so the user can review diffs
 * first without bypassing the native confirmation guarantee.
 */
export function answersWriteBackInEditor(): boolean {
  return !isDesktop()
}

/** Approve or decline a code handoff's changes before they are written to the folder. */
export async function respondLocalAgentWriteBack(
  runId: string,
  decision: LocalAgentWriteBackDecision,
): Promise<void> {
  if (isDesktop()) throw new Error('Answer in the Statecraft dialog.')
  await localApiPost('machine/agent-import/respond', { runId, decision })
}

/** Fetch on-demand before/after text diff for a single file in a pending write-back plan. */
export async function getLocalAgentWriteBackDiff(
  runId: string,
  rel: string,
): Promise<LocalAgentWriteBackFileDiff> {
  if (isDesktop()) return desktop.getLocalAgentWriteBackDiff(runId, rel)
  const { diff } = await localApiPost<{ diff: LocalAgentWriteBackFileDiff }>(
    'machine/agent-import/diff',
    { runId, rel },
  )
  return diff
}

/** Trigger the native OS confirmation dialog in desktop mode. Returns true if approved. */
export function requestDesktopWriteBackConfirm(runId: string): Promise<boolean> {
  if (!isDesktop()) {
    return Promise.reject(new Error('Native write-back confirmation is desktop-only.'))
  }
  return desktop.requestWriteBackConfirm(runId)
}

/** Decline a pending code handoff write-back in desktop or browser-local mode. */
export async function declineLocalAgentWriteBack(runId: string): Promise<void> {
  if (isDesktop()) {
    await desktop.declineLocalAgentWriteBack(runId)
    return
  }
  await localApiPost('machine/agent-import/respond', { runId, decision: 'decline' })
}

/** Resolve the synced on-disk file path for `(projectId, stateId)`, or null. */
export async function resolveSyncedStateFile(
  projectId: string,
  stateId: string,
): Promise<string | null> {
  if (isDesktop()) return desktop.resolveSyncedStateFile(projectId, stateId)
  const { path } = await localApiPost<{ path: string | null }>(
    'machine/resolve-state-file',
    { projectId, stateId },
  )
  return path ?? null
}

/** Detect allow-listed local IDEs installed on this machine. */
export async function detectInstalledEditors(): Promise<DetectedEditor[]> {
  if (isDesktop()) return desktop.detectInstalledEditors()
  const { editors } = await localApiPost<{ editors: DetectedEditor[] }>(
    'machine/detect-editors',
  )
  return editors ?? []
}

/** Open a confined local file path in an allow-listed IDE. */
export async function openInEditor(
  path: string,
  editor: LocalEditorApp,
): Promise<void> {
  if (isDesktop()) {
    await desktop.openInEditor(path, editor)
    return
  }
  await localApiPost('machine/open-in-editor', { path, editor })
}

/**
 * What to ask a coding agent. With a repository address, the agent clones it
 * and writes the address into `statecraft.yaml` as the `repo:` block.
 */
export function buildMcpImportOneLiner(
  workspaceRef?: string,
  workspaceCount = 1,
  repo?: { url: string; branch?: string },
): string {
  const ws = workspaceRef && workspaceCount > 1 ? ` (workspace ${workspaceRef})` : ''
  if (repo?.url) {
    const branch = repo.branch ? `, branch ${repo.branch}` : ''
    return `Clone ${repo.url}${branch} and import its components into Statecraft${ws}`
  }
  return `Import this repo's components into Statecraft${ws}`
}

/**
 * What to ask a coding agent for a journey import. Without a journey name the
 * agent lists the journeys it finds and the user picks in Statecraft.
 */
export function buildMcpJourneyImportOneLiner(opts: {
  workspaceRef?: string
  workspaceCount?: number
  designSystemName?: string
  designSystemCount?: number
  journeyName?: string
  repo?: { url: string; branch?: string }
}): string {
  const where: string[] = []
  if (opts.workspaceRef && (opts.workspaceCount ?? 1) > 1) where.push(`workspace ${opts.workspaceRef}`)
  if (opts.designSystemName && (opts.designSystemCount ?? 1) > 1) where.push(`design system ${opts.designSystemName}`)
  const suffix = where.length ? ` (${where.join(', ')})` : ''
  const name = opts.journeyName?.trim()
  const what = name ? `the ${name} journey` : 'its user journeys'
  if (opts.repo?.url) {
    const branch = opts.repo.branch ? `, branch ${opts.repo.branch}` : ''
    return `Clone ${opts.repo.url}${branch} and import ${what} into Statecraft${suffix}`
  }
  return name
    ? `Import the ${name} journey from this repo into Statecraft${suffix}`
    : `Import this repo's user journeys into Statecraft${suffix}`
}
