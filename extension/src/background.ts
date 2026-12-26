import { SITE_URL } from './config'
import { ext } from './browserApi'
import {
  isSignedIn,
  signInInteractive,
  signOut,
  getSignedInEmail,
  authedQuery,
  authedMutation,
} from './auth'
import { BackendUnauthenticated } from './backendHttp'
import type {
  PopupRequest,
  ContentMessage,
  BackgroundState,
  CaptureConfig,
  CapturedPage,
  DesignSystemOption,
  ProjectOption,
  WorkspaceOption,
} from './types'

// Background service worker: manages the backend session (auth.ts), handles
// popup requests, injects the content script, captures/crops screenshots,
// creates trace runs, and opens the run page.

const LAST_CONFIG_KEY = 'sc_last_config'

// Active capture session (one at a time). Set on START_CAPTURE, consumed on CAPTURED.
let pendingCapture: { tabId: number; config: CaptureConfig; shot?: Blob | null } | null = null

// -- message routing ----------------------------------------------------------

ext.runtime.onMessage.addListener((msg: PopupRequest | ContentMessage, sender, sendResponse) => {
  handleMessage(msg, sender).then(sendResponse, (err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
  })
  // Keep the message channel open for the async response (Chrome MV3 contract).
  return true
})

async function handleMessage(
  msg: PopupRequest | ContentMessage,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (msg.type) {
    case 'GET_STATE':
      return getState()
    case 'SIGN_IN':
      return signIn()
    case 'SIGN_OUT':
      await signOut()
      return { ok: true }
    case 'LIST_DESIGN_SYSTEMS':
      return { adapters: await listDesignSystems(msg.workspaceId) }
    case 'LIST_PROJECTS':
      return { projects: await listProjects(msg.workspaceId) }
    case 'START_CAPTURE':
      return startCapture(msg.config)
    case 'CAPTURE_SHOOT':
      return handleShoot(msg.rect, msg.devicePixelRatio, sender)
    case 'CAPTURED':
      return handleCaptured(msg.page, sender)
    case 'CAPTURE_CANCELLED':
      pendingCapture = null
      return { ok: true }
    default:
      return { ok: false, error: 'Unknown message' }
  }
}

// -- popup state --------------------------------------------------------------

async function getState(): Promise<BackgroundState> {
  if (!(await isSignedIn())) return { signedIn: false }
  try {
    const email = await getSignedInEmail()
    const rows = await authedQuery<Array<{ _id: string; name: string; slug: string; role: string }>>(
      'workspaces:list',
    )
    const workspaces: WorkspaceOption[] = rows.map((w) => ({
      id: w._id,
      name: w.name,
      slug: w.slug,
      role: w.role,
    }))
    return { signedIn: true, email: email ?? undefined, workspaces }
  } catch (err) {
    if (err instanceof BackendUnauthenticated) return { signedIn: false }
    return { signedIn: true, error: err instanceof Error ? err.message : String(err) }
  }
}

async function signIn(): Promise<{ ok: boolean; email?: string | null; error?: string }> {
  try {
    const email = await signInInteractive()
    return { ok: true, email }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function listDesignSystems(workspaceId: string): Promise<DesignSystemOption[]> {
  const rows = await authedQuery<
    Array<{ _id: string; slug: string; framework: 'react' | 'vue'; builtinKey?: string }>
  >('designSystems:listMetaForWorkspace', { workspaceId })
  return rows
    .map((r) => ({ id: r._id, name: r.slug, framework: r.framework }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

async function listProjects(workspaceId: string): Promise<ProjectOption[]> {
  const rows =
    (await authedQuery<Array<{ _id: string; name: string; framework: 'react' | 'vue' }> | null>(
      'projects:listForWorkspace',
      { workspaceId },
    )) ?? []
  return rows
    .map((r) => ({ id: r._id, name: r.name, framework: r.framework }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

// -- capture lifecycle --------------------------------------------------------

async function startCapture(config: CaptureConfig): Promise<{ ok: boolean; error?: string }> {
  const [tab] = await ext.tabs.query({ active: true, lastFocusedWindow: true })
  if (!tab?.id) return { ok: false, error: 'No active tab to capture.' }
  const url = tab.url ?? ''
  if (/^(chrome|edge|about|moz-extension|chrome-extension):/i.test(url)) {
    return { ok: false, error: 'This page can’t be captured. Open a normal web page and try again.' }
  }
  pendingCapture = { tabId: tab.id, config }
  try {
    await ext.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
  } catch (err) {
    pendingCapture = null
    return { ok: false, error: err instanceof Error ? err.message : 'Could not start capture on this page.' }
  }
  return { ok: true }
}

// Capture the tab after the content script hides its overlay and before it
// draws the status toast. Best-effort: failures degrade to a digest-only run.
async function handleShoot(
  rect: CapturedPage['rect'],
  devicePixelRatio: number,
  sender: chrome.runtime.MessageSender,
): Promise<{ ok: boolean }> {
  const tabId = sender.tab?.id
  const windowId = sender.tab?.windowId
  if (!pendingCapture || pendingCapture.tabId !== tabId) return { ok: false }
  if (typeof windowId !== 'number') {
    pendingCapture.shot = null
    return { ok: true }
  }
  try {
    pendingCapture.shot = await captureAndCrop(windowId, rect, devicePixelRatio)
  } catch {
    pendingCapture.shot = null
  }
  return { ok: true }
}

async function handleCaptured(
  page: CapturedPage,
  sender: chrome.runtime.MessageSender,
): Promise<{ ok: boolean; runUrl?: string; error?: string }> {
  const tabId = sender.tab?.id
  const windowId = sender.tab?.windowId
  if (!pendingCapture || pendingCapture.tabId !== tabId) {
    return { ok: false, error: 'No capture in progress for this tab.' }
  }
  const { config } = pendingCapture
  // Reuse the screenshot taken during CAPTURE_SHOOT (before the toast was drawn).
  const screenshot = pendingCapture.shot ?? null
  pendingCapture = null
  void windowId

  try {
    const created = await authedMutation<{ runId: string; screenshotUploadUrl?: string }>(
      'traceRuns:create',
      {
        workspaceId: config.workspaceId,
        capture: {
          kind: 'client',
          digest: page.digest,
          sourceUrl: page.url,
          note: config.note,
        },
        clientScreenshot: !!screenshot,
        destination: config.destination,
      },
    )

    // When a screenshot upload URL is returned, upload and dispatch explicitly;
    // otherwise `traceRuns:create` already dispatched the worker.
    if (created.screenshotUploadUrl) {
      let storageId: string | undefined
      if (screenshot) {
        try {
          storageId = await uploadScreenshot(created.screenshotUploadUrl, screenshot)
        } catch {
          storageId = undefined
        }
      }
      await authedMutation('traceRuns:dispatchClientRun', { runId: created.runId, storageId })
    }

    await ext.storage.local.set({ [LAST_CONFIG_KEY]: config })
    const runUrl = `${SITE_URL}/w/${config.workspaceId}/trace/${created.runId}`
    await ext.tabs.create({ url: runUrl })
    return { ok: true, runUrl }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// -- screenshot helpers -------------------------------------------------------

// Capture the visible tab and crop to the selected element's viewport rect
// (converting CSS px → device px). Falls back to the full viewport if the crop
// would be empty (e.g. an element scrolled partly out of view).
async function captureAndCrop(
  windowId: number,
  rect: CapturedPage['rect'],
  dpr: number,
): Promise<Blob> {
  const dataUrl = await ext.tabs.captureVisibleTab(windowId, { format: 'png' })
  const fullBlob = await (await fetch(dataUrl)).blob()
  const bitmap = await createImageBitmap(fullBlob)

  const sx = Math.max(0, Math.floor(rect.x * dpr))
  const sy = Math.max(0, Math.floor(rect.y * dpr))
  const sw = Math.min(bitmap.width - sx, Math.ceil(rect.width * dpr))
  const sh = Math.min(bitmap.height - sy, Math.ceil(rect.height * dpr))
  if (sw <= 0 || sh <= 0) return fullBlob

  const canvas = new OffscreenCanvas(sw, sh)
  const ctx = canvas.getContext('2d')
  if (!ctx) return fullBlob
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh)
  return canvas.convertToBlob({ type: 'image/png' })
}

async function uploadScreenshot(uploadUrl: string, blob: Blob): Promise<string> {
  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'image/png' },
    body: blob,
  })
  if (!res.ok) throw new Error(`Screenshot upload failed (HTTP ${res.status}).`)
  const { storageId } = (await res.json()) as { storageId: string }
  return storageId
}
