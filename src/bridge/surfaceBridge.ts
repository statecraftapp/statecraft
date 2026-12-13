/**
 * Typed MessageChannel bridge for single-frame preview surfaces hosted on the
 * isolated canvas origin (`canvas.html?surface=play|tile|capture`).
 *
 * Issue #311: editor routes (`PlayRoute`, `PaletteTilePreview`,
 * `paletteCaptureRig`, and the design-system detail/gallery pages built on
 * them) never mount `srcdoc` iframes on `editor.*`. Instead they embed a
 * cross-origin `canvas.html?surface=…` iframe, establish one dedicated
 * `MessagePort` via the same origin-checked handshake discipline as
 * `parentBridge.ts` / `canvasBridge.ts`, and send only plain structured-clone
 * data across it.
 */

import type { Transition } from '../types'
import type { DesignSystemAdapter, ThemeMode } from '../types/designSystem'
import type { FrameStage } from '../components/frameHost/useFrameMountStatus'
import type { PreviewFit } from '../components/palette/framePlacement'
import { getCanvasOrigin, getEditorOrigin, UNKNOWN_ORIGIN } from './origins'
import { onPortMessage, postOnPort } from './protocol'

export { onPortMessage, postOnPort }

export type CanvasSurfaceKind = 'play' | 'tile' | 'capture'

export const SURFACE_READY = 'sc:surface-ready' as const
export const SURFACE_INIT = 'sc:surface-init' as const

export interface SurfaceReadyMessage {
  type: typeof SURFACE_READY
  surface: CanvasSurfaceKind
  instanceId: string
}

export interface SurfaceInitMessage {
  type: typeof SURFACE_INIT
  ports: readonly [MessagePort]
}

// ---------------------------------------------------------------------------
// Play surface (`surface=play`)
// ---------------------------------------------------------------------------

export type PlaySurfaceToCanvasMessage =
  | {
      kind: 'play:set-adapter'
      adapter: DesignSystemAdapter
    }
  | {
      kind: 'play:render'
      stateId: string
      codeToRender: string
      framework: 'react' | 'vue'
      themeMode: ThemeMode
      transitions: Transition[]
    }

export type PlaySurfaceToEditorMessage =
  | {
      kind: 'play:status'
      frameReady: boolean
      stage: FrameStage
      fontsReady: boolean
      error: string | null
    }
  | {
      kind: 'play:navigate'
      toStateId: string
    }
  | {
      // Escape pressed in the Play frame. The editor cannot see key presses
      // inside a frame on another origin, so the frame tells it.
      kind: 'play:escape'
    }

// ---------------------------------------------------------------------------
// Tile / detail viewer surface (`surface=tile`)
// ---------------------------------------------------------------------------

export type TileSurfaceToCanvasMessage =
  | {
      kind: 'tile:set-adapter'
      adapter: DesignSystemAdapter
    }
  | {
      kind: 'tile:update'
      codeToRender: string
      slotWidth: number
      slotHeight: number
      framework: 'react' | 'vue'
      fit: PreviewFit
      themeMode: ThemeMode
    }

export type TileSurfaceToEditorMessage =
  | { kind: 'tile:booted' }
  | { kind: 'tile:frame-bg'; bg: string }
  | { kind: 'tile:content-size'; size: { w: number; h: number } }

// ---------------------------------------------------------------------------
// Offscreen screenshot capture surface (`surface=capture`)
// ---------------------------------------------------------------------------

export type CaptureSurfaceToCanvasMessage =
  | {
      kind: 'capture:init'
      adapter: DesignSystemAdapter
      framework: 'react' | 'vue'
      themeMode: ThemeMode
      slotWidth: number
      slotHeight: number
    }
  | {
      kind: 'capture:run'
      requestId: number
      snippet: string
      slotW: number
      slotH: number
    }

export type CaptureSurfaceToEditorMessage =
  | { kind: 'capture:ready' }
  | {
      kind: 'capture:result'
      requestId: number
      frameBackground: string | null
      outcome:
        | { status: 'ok'; blob: Blob; width: number; height: number }
        | { status: 'failed'; reason: 'blank' | 'error'; message?: string }
    }

// ---------------------------------------------------------------------------
// Editor-side handshake check
// ---------------------------------------------------------------------------

/**
 * Returns the `sc:surface-ready` message when `event` comes from the surface
 * frame's own window on the canvas origin, and `null` otherwise.
 *
 * A message from the editor's own origin is never accepted, even when the
 * canvas origin is set to the same value by mistake. Code on the editor's
 * origin has the editor's sign-in, so it must not be treated as a frame.
 */
export function acceptSurfaceReady(
  event: Pick<MessageEvent, 'origin' | 'source' | 'data'>,
  expected: {
    frameWindow: Window | null | undefined
    canvasOrigin: string
    editorOrigin: string
    surface: CanvasSurfaceKind
  },
): SurfaceReadyMessage | null {
  if (!expected.frameWindow || event.source !== expected.frameWindow) return null
  if (event.origin !== expected.canvasOrigin) return null
  if (event.origin === expected.editorOrigin) return null
  const data = event.data as SurfaceReadyMessage | undefined
  if (!data || data.type !== SURFACE_READY || data.surface !== expected.surface) return null
  if (typeof data.instanceId !== 'string') return null
  return data
}

// ---------------------------------------------------------------------------
// Canvas-side handshake
// ---------------------------------------------------------------------------

export interface SurfaceConnection {
  port: MessagePort
  parentOrigin: string
}

export function initSurfaceBridgeCanvasSide(
  surface: CanvasSurfaceKind,
  onConnection: (conn: SurfaceConnection) => void,
): () => void {
  const instanceId = crypto.randomUUID()
  const expectedOrigin = getEditorOrigin()
  let currentPort: MessagePort | null = null
  let settled = false

  const postReady = () => {
    const msg: SurfaceReadyMessage = {
      type: SURFACE_READY,
      surface,
      instanceId,
    }
    window.parent.postMessage(msg, UNKNOWN_ORIGIN)
  }

  let interval: ReturnType<typeof setInterval> = setInterval(postReady, 200)

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return
    if (expectedOrigin !== UNKNOWN_ORIGIN && event.origin !== expectedOrigin) return
    const data = event.data as SurfaceInitMessage | undefined
    if (!data || data.type !== SURFACE_INIT) return
    if (!Array.isArray(data.ports) || data.ports.length !== 1) return

    const [nextPort] = data.ports
    if (currentPort) {
      currentPort.close()
    }
    currentPort = nextPort
    if (!settled) {
      settled = true
      clearInterval(interval)
      // Keep a slow heartbeat for dev HMR recovery, matching canvasBridge.ts.
      interval = setInterval(postReady, 5000)
    }
    onConnection({ port: nextPort, parentOrigin: event.origin })
  }

  window.addEventListener('message', onMessage)
  postReady()

  return () => {
    window.removeEventListener('message', onMessage)
    clearInterval(interval)
    if (currentPort) {
      currentPort.close()
      currentPort = null
    }
  }
}

export function buildCanvasSurfaceUrl(surface: CanvasSurfaceKind, reloadNonce = 0): string {
  const origin = getCanvasOrigin()
  const params = new URLSearchParams()
  params.set('surface', surface)
  if (reloadNonce > 0) params.set('_r', String(reloadNonce))
  return `${origin}/?${params.toString()}`
}
