// Folder imports (#223), component editing (#164/#244) and write-to-folder
// handoff (#244/#318) from whichever front door this editor has.
//
// - The desktop app picks with a native dialog and serves from its own
//   process (`desktopBridge.ts`).
// - A browser on one machine (`statecraft local start`) picks with the
//   editor's own folder browser (`FolderPickerHost`) and asks the local stack
//   to bind, resolve, serve or apply, through `/local/*` on the editor's own
//   origin (`scripts/local/lib/localApi.mjs`). The request carries the
//   per-install sign-in secret, which only this page has.
// - Anywhere else (a team server) there is no process on the user's machine to
//   serve from, so `canImportFolder()` is false and the UI points at the CLI
//   or desktop app.
//
// Either way the folder is served by the Rust `folder_serve` / `folder_apply`
// code, under its deny-list, gitignore pruning and manifest-derived write
// scope, and the path never reaches Backend.
import { isDesktop } from './desktop'
import { isMacPlatform } from './platformKeys'
import * as desktop from './desktopBridge'
import type { FolderBinding, FolderRunKind } from './desktopBridge'
import { runtimeConfig } from './runtimeConfig'
import {
  requestFolderPick,
  type FolderPickMode,
} from './folderPickRequest'

export type { FolderBinding, FolderPickMode, FolderRunKind }
export type FolderImportRunKind = 'journey' | 'designSystem'

/** True when this editor can pick, bind, serve and write to a local folder. */
export function canImportFolder(): boolean {
  return isDesktop() || isBrowserLocal()
}

/** Where the folder is read from or written to, for copy. */
export function folderImportPlace(): string {
  return isMacPlatform() ? 'this Mac' : 'this computer'
}

export function isBrowserLocal(): boolean {
  const cfg = runtimeConfig()
  return cfg.localMode && !!cfg.localSignInSecret
}

function browserLocal(): boolean {
  return isBrowserLocal()
}

export interface LocalFolderRoot {
  label: string
  path: string
}

export interface LocalFolderHints {
  hasManifest: boolean
  hasPackageJson: boolean
  hasGit: boolean
}

export interface LocalFolderEntry {
  name: string
  kind?: 'directory' | 'file'
  hasManifest?: boolean
  hasPackageJson?: boolean
  hasGit?: boolean
  isStatecraftYaml?: boolean
}

/** A folder listing from the local stack: directory names and lightweight repo hints. */
export interface LocalFolderListing {
  path: string
  parent: string | null
  home: string
  platform?: string
  roots?: LocalFolderRoot[]
  currentHints?: LocalFolderHints
  entries: LocalFolderEntry[]
  truncated: boolean
  hiddenCount: number
}

export class LocalApiError extends Error {
  code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

export async function localApiPost<T>(
  route: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const res = await fetch(`/local/${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${runtimeConfig().localSignInSecret ?? ''}`,
    },
    body: JSON.stringify(body),
    credentials: 'omit',
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!res.ok) throw new LocalApiError(data.error ?? `Request failed (${res.status})`, data.code)
  return data as T
}

const localApi = localApiPost

/** List the folders inside `path` (home when empty). Browser, one machine only. */
export function listLocalFolders(
  path: string,
  showHidden: boolean,
  includeManifestFiles = false,
): Promise<LocalFolderListing> {
  return localApi('folders', { path, showHidden, includeManifestFiles })
}

/** Ask whether `path` can be served as an import root. Resolves to its canonical path. */
export async function checkLocalFolder(path: string): Promise<string> {
  const { path: canonical } = await localApi<{ path: string }>('folder-check', { path })
  return canonical
}

/** Validate and canonicalise a local sync folder path (creating it if needed). */
export async function checkLocalSyncFolder(path: string): Promise<string> {
  const { path: canonical } = await localApi<{ path: string }>('sync-folder-check', { path })
  return canonical
}

/** Validate and canonicalise a `statecraft.yaml` file (or a folder containing one). */
export async function checkLocalManifestFile(path: string): Promise<string> {
  const { path: canonical } = await localApi<{ path: string }>('manifest-file-check', { path })
  return canonical
}

/** Open the native OS file/folder dialog via the local stack (`osascript` on macOS,
 * `zenity`/`kdialog` on Linux, PowerShell dialog on Windows). */
export async function pickNativeLocalPath(
  mode: FolderPickMode,
): Promise<{ path: string | null; cancelled: boolean }> {
  return localApi('folder-pick-native', { mode })
}

/** Pick a local folder or manifest using the native OS dialog first, falling
 * back to the in-browser picker only when no graphical OS dialog is available
 * (for example headless Linux over SSH). */
export async function pickBrowserLocalPath(
  mode: FolderPickMode = 'import-folder',
): Promise<string | null> {
  try {
    const res = await pickNativeLocalPath(mode)
    return res.cancelled ? null : res.path
  } catch (err) {
    if (err instanceof LocalApiError && err.code === 'NO_NATIVE_PICKER') {
      return requestFolderPick(mode)
    }
    throw err
  }
}

/** Pick a folder to import or bind. Resolves to its path, or null on cancel. */
export function pickImportFolder(): Promise<string | null> {
  if (isDesktop()) return desktop.pickImportFolder()
  return pickBrowserLocalPath('import-folder')
}

/** Start serving `path` to the worker for `runId`. */
export async function startFolderImportServe(args: {
  runId: string
  runKind: FolderImportRunKind
  path: string
}): Promise<void> {
  if (isDesktop()) return desktop.startFolderImportServe(args)
  await localApi('folder-serve', args)
}

/** Serve the folder already served for `runId` again (the DS publish step).
 * `'needs-repick'` when this session no longer knows it. */
export async function resumeFolderImportServe(
  runId: string,
  runKind: FolderImportRunKind,
): Promise<'served' | 'needs-repick'> {
  if (isDesktop()) return desktop.resumeFolderImportServe(runId, runKind)
  try {
    await localApi('folder-serve/resume', { runId, runKind })
    return 'served'
  } catch (err) {
    if (err instanceof LocalApiError && err.code === 'NEEDS_REPICK') return 'needs-repick'
    throw err
  }
}

/** Durably record which local folder a folder-imported design system came from
 * (`folder-sources.json`, shared by the desktop app, browser stack and CLI). */
export async function bindDesignSystemFolder(args: {
  workspaceId: string
  designSystemId: string
  manifestPath?: string
  runId?: string
  path?: string
}): Promise<'bound' | 'needs-repick'> {
  if (isDesktop()) return desktop.bindDesignSystemFolder(args)
  try {
    await localApi('folder-source/bind', {
      workspaceId: args.workspaceId,
      designSystemId: args.designSystemId,
      manifestPath: args.manifestPath ?? '',
      runId: args.runId ?? null,
      path: args.path ?? null,
    })
    return 'bound'
  } catch (err) {
    if (err instanceof LocalApiError && err.code === 'NEEDS_REPICK') return 'needs-repick'
    throw err
  }
}

/** Look up the folder bound to `designSystemId` on this machine, or null. */
export async function resolveDesignSystemFolder(
  designSystemId: string,
): Promise<FolderBinding | null> {
  if (isDesktop()) return desktop.resolveDesignSystemFolder(designSystemId)
  if (!browserLocal()) return null
  const { binding } = await localApi<{ binding: FolderBinding | null }>('folder-source/resolve', {
    designSystemId,
  })
  return binding
}

/** Serve the folder bound to `designSystemId` to a component-edit or preview run. */
export async function serveFolderForDesignSystem(args: {
  designSystemId: string
  runId: string
  runKind: FolderRunKind
}): Promise<'served' | 'needs-repick'> {
  if (isDesktop()) return desktop.serveFolderForDesignSystem(args)
  try {
    await localApi('folder-source/serve', args)
    return 'served'
  } catch (err) {
    if (err instanceof LocalApiError && err.code === 'NEEDS_REPICK') return 'needs-repick'
    throw err
  }
}

/** Serve a bound folder in apply mode so a handoff run can write verified
 * changes into the user's working tree after explicit confirmation. */
export async function startComponentApply(args: {
  designSystemId: string
  runId: string
}): Promise<'serving' | 'needs-repick'> {
  if (isDesktop()) return desktop.startComponentApply(args)
  try {
    await localApi('folder-apply', args)
    watchBrowserApplyConfirm()
    return 'serving'
  } catch (err) {
    if (err instanceof LocalApiError && err.code === 'NEEDS_REPICK') return 'needs-repick'
    throw err
  }
}

// --- Browser apply confirmation --------------------------------------------

export interface PendingBrowserApply {
  runId: string
  label: string
  files: string[]
  /** The files in `files` that do not exist yet. */
  newFiles?: string[]
}

type ApplyListener = () => void

let currentPendingApply: PendingBrowserApply | null = null
const applyListeners = new Set<ApplyListener>()
let pollTimer: ReturnType<typeof setInterval> | null = null
let pollUntil = 0

function setPendingApply(next: PendingBrowserApply | null) {
  const same =
    currentPendingApply?.runId === next?.runId &&
    currentPendingApply?.files.length === next?.files.length
  if (same) return
  currentPendingApply = next
  for (const l of applyListeners) l()
}

async function pollPendingApply() {
  if (!browserLocal() || Date.now() > pollUntil) {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    setPendingApply(null)
    return
  }
  try {
    const { pending } = await localApi<{ pending: PendingBrowserApply | null }>(
      'folder-apply/pending',
      {},
    )
    setPendingApply(pending)
  } catch {
    // Transient error while polling; try again on the next tick.
  }
}

/** Start watching `/local/folder-apply/pending` for a browser apply prompt.
 * Called automatically by `startComponentApply`, and by `ExportRunRoute` while
 * a local-folder export run is active so a refreshed tab still prompts. */
export function watchBrowserApplyConfirm(): void {
  if (!browserLocal()) return
  // Export + verify + 5-minute confirmation window: watch for 15 minutes from
  // the latest start/heartbeat.
  pollUntil = Date.now() + 15 * 60_000
  void pollPendingApply()
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      void pollPendingApply()
    }, 1500)
  }
}

export function getPendingBrowserApply(): PendingBrowserApply | null {
  return currentPendingApply
}

export function subscribeBrowserApply(listener: ApplyListener): () => void {
  applyListeners.add(listener)
  return () => applyListeners.delete(listener)
}

export async function respondBrowserApply(runId: string, approved: boolean): Promise<void> {
  await localApi('folder-apply/respond', { runId, approved })
  setPendingApply(null)
}
