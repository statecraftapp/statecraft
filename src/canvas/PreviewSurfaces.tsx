/**
 * Single-frame preview surfaces mounted on `canvas.<host>` when `canvas.html`
 * is opened with `?surface=play|tile|capture` (issue #311).
 *
 * Each surface runs `IframeStateFrame` inside the unauthenticated canvas origin
 * and communicates with the embedding editor route strictly over a dedicated
 * `MessagePort` (`src/bridge/surfaceBridge.ts`). All direct DOM access to the
 * inner `srcdoc` frame (fiber stamper, `closestDeep` transition hit-testing,
 * `placeFrameRoot`, `sampleFrameBackground`, `primeFontEmbedCss` and
 * `rasterizeFrame`) happens in-process here on `canvas.<host>`.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { rebaseAdapterToOrigin } from '../adapters/resolver'
import {
  initSurfaceBridgeCanvasSide,
  onPortMessage,
  postOnPort,
  type CaptureSurfaceToCanvasMessage,
  type CaptureSurfaceToEditorMessage,
  type PlaySurfaceToCanvasMessage,
  type PlaySurfaceToEditorMessage,
  type SurfaceConnection,
  type TileSurfaceToCanvasMessage,
  type TileSurfaceToEditorMessage,
} from '../bridge/surfaceBridge'
import { useFrameMountStatus } from '../components/frameHost/useFrameMountStatus'
import {
  awaitFrameSettled,
  injectPaletteCenterCss,
  placeFrameRoot,
  sampleFrameBackground,
  type PreviewFit,
} from '../components/palette/framePlacement'
import { primeFontEmbedCss, rasterizeFrame } from '../components/palette/rasterizeFrame'
import type { Transition } from '../types'
import type { DesignSystemAdapter, ThemeMode } from '../types/designSystem'
import { wrapMultiRootJsx } from '../utils/astUtils'
import { resolveTransitionMarker } from '../utils/resolveTransitionMarker'
import { closestDeep, deepEventTarget } from '../utils/stampElementIds'
import { StaticCanvasDesignSystemProvider } from './contexts/CanvasDesignSystemContext'
import { IframeStateFrame, type IframeReadyPayload } from './IframeStateFrame'

const EMPTY_IDS: string[] = []

function useSurfaceConnection(surface: 'play' | 'tile' | 'capture'): SurfaceConnection | null {
  const [conn, setConn] = useState<SurfaceConnection | null>(null)
  useEffect(() => initSurfaceBridgeCanvasSide(surface, setConn), [surface])
  return conn
}

// ---------------------------------------------------------------------------
// Play surface (`?surface=play`)
// ---------------------------------------------------------------------------

interface PlayRenderState {
  stateId: string
  codeToRender: string
  framework: 'react' | 'vue'
  themeMode: ThemeMode
  transitions: Transition[]
}

export const CanvasPlaySurface: React.FC = () => {
  const conn = useSurfaceConnection('play')
  const [adapter, setAdapter] = useState<DesignSystemAdapter | null>(null)
  const [renderState, setRenderState] = useState<PlayRenderState | null>(null)
  const [framePayload, setFramePayload] = useState<IframeReadyPayload | null>(null)
  const [fontsReady, setFontsReady] = useState(false)
  // A Play transition renders a new state in the same frame. Its error, if
  // any, replaces the last one.
  const { stage, error } = useFrameMountStatus(
    framePayload,
    renderState ? `${renderState.stateId}\n${renderState.codeToRender}` : undefined,
  )

  useEffect(() => {
    if (!conn) return
    return onPortMessage<PlaySurfaceToCanvasMessage>(conn.port, (msg) => {
      if (msg.kind === 'play:set-adapter') {
        setAdapter(rebaseAdapterToOrigin(msg.adapter, window.location.origin, conn.parentOrigin))
      } else if (msg.kind === 'play:render') {
        setRenderState({
          stateId: msg.stateId,
          codeToRender: msg.codeToRender,
          framework: msg.framework,
          themeMode: msg.themeMode,
          transitions: msg.transitions,
        })
      }
    })
  }, [conn])

  useEffect(() => {
    if (!framePayload) {
      setFontsReady(false)
      return
    }
    let cancelled = false
    const doc = framePayload.innerDocument as Document & { fonts?: FontFaceSet }
    const finish = () => {
      if (cancelled) return
      requestAnimationFrame(() => {
        if (!cancelled) setFontsReady(true)
      })
    }
    if (doc.fonts && typeof doc.fonts.ready?.then === 'function') {
      doc.fonts.ready.then(finish, finish)
    } else {
      finish()
    }
    return () => {
      cancelled = true
      setFontsReady(false)
    }
  }, [framePayload])

  useEffect(() => {
    if (!conn) return
    postOnPort<PlaySurfaceToEditorMessage>(conn.port, {
      kind: 'play:status',
      frameReady: framePayload != null,
      stage,
      fontsReady,
      error,
    })
  }, [conn, framePayload, stage, fontsReady, error])

  useEffect(() => {
    if (!conn || !framePayload || !renderState) return
    const doc = framePayload.innerDocument
    const { transitions, stateId } = renderState
    const onClick = (e: MouseEvent) => {
      const target = deepEventTarget(e)
      if (!target) return
      const el = closestDeep(target, '[data-transition]')
      if (!el) return
      const marker = el.getAttribute('data-transition')
      if (!marker) return
      const transition = resolveTransitionMarker(transitions, marker, stateId)
      if (!transition) return
      e.preventDefault()
      e.stopPropagation()
      postOnPort<PlaySurfaceToEditorMessage>(conn.port, {
        kind: 'play:navigate',
        toStateId: transition.toStateId,
      })
    }
    doc.addEventListener('click', onClick, true)
    return () => doc.removeEventListener('click', onClick, true)
  }, [conn, framePayload, renderState])

  // The editor closes Play on Escape, but cannot see key presses in this
  // frame, which is on another origin. Tell it over the port. Key presses in
  // the state frame reach this window through `IframeStateFrame`, which does
  // not pass them on while the user types in a field.
  useEffect(() => {
    if (!conn) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      postOnPort<PlaySurfaceToEditorMessage>(conn.port, { kind: 'play:escape' })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [conn])

  if (!adapter || !renderState) return null

  return (
    <StaticCanvasDesignSystemProvider themeMode={renderState.themeMode}>
      <IframeStateFrame
        codeToRender={renderState.codeToRender}
        stateId={renderState.stateId}
        adapter={adapter}
        selectedElementIds={EMPTY_IDS}
        hoveredElementId={null}
        onReady={setFramePayload}
        scrollable
        framework={renderState.framework}
      />
    </StaticCanvasDesignSystemProvider>
  )
}

// ---------------------------------------------------------------------------
// Tile / detail viewer surface (`?surface=tile`)
// ---------------------------------------------------------------------------

interface TileUpdateState {
  codeToRender: string
  slotWidth: number
  slotHeight: number
  framework: 'react' | 'vue'
  fit: PreviewFit
  themeMode: ThemeMode
}

export const CanvasTileSurface: React.FC = () => {
  const conn = useSurfaceConnection('tile')
  const [adapter, setAdapter] = useState<DesignSystemAdapter | null>(null)
  const [tile, setTile] = useState<TileUpdateState | null>(null)
  const [iframeHandle, setIframeHandle] = useState<IframeReadyPayload | null>(null)
  const fitRef = useRef<PreviewFit>('clip')
  if (tile) fitRef.current = tile.fit

  useEffect(() => {
    if (!conn) return
    return onPortMessage<TileSurfaceToCanvasMessage>(conn.port, (msg) => {
      if (msg.kind === 'tile:set-adapter') {
        setAdapter(rebaseAdapterToOrigin(msg.adapter, window.location.origin, conn.parentOrigin))
      } else if (msg.kind === 'tile:update') {
        setTile({
          codeToRender: msg.codeToRender,
          slotWidth: msg.slotWidth,
          slotHeight: msg.slotHeight,
          framework: msg.framework,
          fit: msg.fit,
          themeMode: msg.themeMode,
        })
      }
    })
  }, [conn])

  const handleReady = useCallback((payload: IframeReadyPayload | null) => {
    if (payload) injectPaletteCenterCss(payload.innerDocument, fitRef.current)
    setIframeHandle(payload)
  }, [])

  const bootedFiredRef = useRef(false)
  useEffect(() => {
    if (conn && iframeHandle && !bootedFiredRef.current) {
      bootedFiredRef.current = true
      postOnPort<TileSurfaceToEditorMessage>(conn.port, { kind: 'tile:booted' })
    }
  }, [conn, iframeHandle])

  useEffect(() => {
    if (!conn || !iframeHandle || !tile) return
    const root = iframeHandle.innerDocument.getElementById('frame-root')
    if (!root) return
    let lastReported = ''
    const place = () => {
      const size = placeFrameRoot(root, tile.slotWidth, tile.slotHeight, tile.fit)
      if (size.w && size.h) {
        const key = `${size.w}x${size.h}`
        if (key !== lastReported) {
          lastReported = key
          postOnPort<TileSurfaceToEditorMessage>(conn.port, {
            kind: 'tile:content-size',
            size,
          })
        }
      }
    }
    place()
    const ro = new ResizeObserver(place)
    ro.observe(root)
    let cancelled = false
    void awaitFrameSettled({
      doc: iframeHandle.innerDocument,
      slotW: tile.slotWidth,
      slotH: tile.slotHeight,
      fit: tile.fit,
      cancelled: () => cancelled,
    })
    return () => {
      cancelled = true
      ro.disconnect()
    }
  }, [conn, iframeHandle, tile])

  const codeToRender = tile?.codeToRender
  useEffect(() => {
    if (!conn || !iframeHandle || codeToRender === undefined) return
    const { innerDocument: doc, innerWindow: win } = iframeHandle
    injectPaletteCenterCss(doc, fitRef.current)
    let raf = 0
    let tries = 0
    let lastBg: string | null = null
    const sample = () => {
      tries++
      const pick = sampleFrameBackground(doc, win)
      if (pick && pick !== lastBg) {
        lastBg = pick
        postOnPort<TileSurfaceToEditorMessage>(conn.port, {
          kind: 'tile:frame-bg',
          bg: pick,
        })
      }
      if (tries < 12) raf = requestAnimationFrame(sample)
    }
    raf = requestAnimationFrame(sample)
    return () => cancelAnimationFrame(raf)
  }, [conn, iframeHandle, codeToRender])

  if (!adapter || !tile) return null

  return (
    <StaticCanvasDesignSystemProvider themeMode={tile.themeMode}>
      <IframeStateFrame
        codeToRender={tile.codeToRender}
        stateId="palette-preview"
        adapter={adapter}
        selectedElementIds={EMPTY_IDS}
        hoveredElementId={null}
        onReady={handleReady}
        framework={tile.framework}
      />
    </StaticCanvasDesignSystemProvider>
  )
}

// ---------------------------------------------------------------------------
// Offscreen screenshot capture surface (`?surface=capture`)
// ---------------------------------------------------------------------------

const IDLE_REACT = '<div data-sc-rig-idle="1" />'
const IDLE_VUE = '<template><div data-sc-rig-idle="1" /></template>'
const FONT_PRIME_TIMEOUT_MS = 6000
const RIG_SETTLE_FRAMES = 10
const RIG_CAP_FRAMES = 90

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
// Offscreen subframes have requestAnimationFrame suspended in WebKit; drive
// the settle loop on a 16ms timer so Safari / WKWebView never stall.
const offscreenTick = (cb: () => void) => {
  setTimeout(cb, 16)
}

function firstMutationOr(target: Node, win: Window, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const Observer =
      (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ??
      MutationObserver
    let done = false
    const finish = () => {
      if (done) return
      done = true
      mo.disconnect()
      clearTimeout(t)
      resolve()
    }
    const mo = new Observer(finish)
    const t = setTimeout(finish, ms)
    try {
      mo.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      })
    } catch {
      finish()
    }
  })
}

interface CaptureInitState {
  adapter: DesignSystemAdapter
  framework: 'react' | 'vue'
  themeMode: ThemeMode
  slotWidth: number
  slotHeight: number
}

export const CanvasCaptureSurface: React.FC = () => {
  const conn = useSurfaceConnection('capture')
  const [init, setInit] = useState<CaptureInitState | null>(null)
  const [handle, setHandle] = useState<IframeReadyPayload | null>(null)
  const [fontEmbedCss, setFontEmbedCss] = useState<string | null>(null)
  const pushCodeRef = useRef<(code: string) => void>(() => {})
  const capturedAnyRef = useRef(false)
  const activeRunTokenRef = useRef(0)

  const handleReady = useCallback((payload: IframeReadyPayload | null) => {
    if (payload) injectPaletteCenterCss(payload.innerDocument, 'clip')
    setHandle(payload)
  }, [])

  useEffect(() => {
    if (!handle) {
      setFontEmbedCss(null)
      return
    }
    let cancelled = false
    const root = handle.innerDocument.getElementById('frame-root')
    if (!root) {
      setFontEmbedCss('')
      return
    }
    void (async () => {
      try {
        await handle.innerDocument.fonts.ready
      } catch {
        /* optional */
      }
      let css = ''
      let timedOut = false
      try {
        css = await Promise.race([
          primeFontEmbedCss(handle.innerDocument, root),
          delay(FONT_PRIME_TIMEOUT_MS).then(() => {
            timedOut = true
            return ''
          }),
        ])
      } catch {
        css = ''
      }
      if (cancelled) return
      console.info(
        `[palette-capture] font embed css: ${css.length} bytes` +
          (timedOut ? ' (timed out — previews will use fallback typefaces)' : ''),
      )
      setFontEmbedCss(css)
    })()
    return () => {
      cancelled = true
    }
  }, [handle])

  useEffect(() => {
    if (!conn || !handle || fontEmbedCss === null) return
    postOnPort<CaptureSurfaceToEditorMessage>(conn.port, { kind: 'capture:ready' })
  }, [conn, handle, fontEmbedCss])

  const stateRef = useRef({ handle, fontEmbedCss, init })
  stateRef.current = { handle, fontEmbedCss, init }

  useEffect(() => {
    if (!conn) return
    return onPortMessage<CaptureSurfaceToCanvasMessage>(conn.port, (msg) => {
      if (msg.kind === 'capture:init') {
        activeRunTokenRef.current++
        capturedAnyRef.current = false
        setHandle(null)
        setFontEmbedCss(null)
        setInit({
          adapter: rebaseAdapterToOrigin(
            msg.adapter,
            window.location.origin,
            conn.parentOrigin,
          ),
          framework: msg.framework,
          themeMode: msg.themeMode,
          slotWidth: msg.slotWidth,
          slotHeight: msg.slotHeight,
        })
        return
      }
      if (msg.kind === 'capture:run') {
        const token = ++activeRunTokenRef.current
        const alive = () => activeRunTokenRef.current === token
        void (async () => {
          const { handle: h, fontEmbedCss: fonts, init: curInit } = stateRef.current
          if (!h || fonts === null || !curInit) {
            postOnPort<CaptureSurfaceToEditorMessage>(conn.port, {
              kind: 'capture:result',
              requestId: msg.requestId,
              frameBackground: null,
              outcome: { status: 'failed', reason: 'error', message: 'rig not ready' },
            })
            return
          }
          const { innerDocument: doc, innerWindow: win } = h
          const root = doc.getElementById('frame-root')
          if (!root) {
            postOnPort<CaptureSurfaceToEditorMessage>(conn.port, {
              kind: 'capture:result',
              requestId: msg.requestId,
              frameBackground: null,
              outcome: { status: 'failed', reason: 'error', message: 'no #frame-root' },
            })
            return
          }

          const code = curInit.framework === 'vue' ? msg.snippet : wrapMultiRootJsx(msg.snippet)
          const mutated = firstMutationOr(root, win, 200)
          pushCodeRef.current(code)
          await mutated
          if (!alive()) return

          try {
            await doc.fonts.ready
          } catch {
            /* not all engines expose it */
          }

          const settled = await awaitFrameSettled({
            doc,
            slotW: msg.slotW,
            slotH: msg.slotH,
            fit: 'clip',
            settleFrames: RIG_SETTLE_FRAMES,
            capFrames: RIG_CAP_FRAMES,
            cancelled: () => !alive(),
            tick: offscreenTick,
          })
          if (!alive()) return

          const bg = sampleFrameBackground(doc, win)
          const renderedSomething = !!root.firstElementChild && settled.w > 2 && settled.h > 2

          const shoot = () =>
            rasterizeFrame({
              body: doc.body,
              width: msg.slotW,
              height: msg.slotH,
              pixelRatio: Math.min(win.devicePixelRatio || 1, 2),
              fontEmbedCSS: fonts,
            })

          let result
          try {
            result = await shoot()
            if (result.blank && !capturedAnyRef.current && renderedSomething) {
              result = await shoot()
            }
          } catch (e) {
            if (!alive()) return
            postOnPort<CaptureSurfaceToEditorMessage>(conn.port, {
              kind: 'capture:result',
              requestId: msg.requestId,
              frameBackground: bg,
              outcome: {
                status: 'failed',
                reason: 'error',
                message: String((e as Error)?.message ?? e),
              },
            })
            return
          }
          capturedAnyRef.current = true
          if (!alive()) return

          if (result.blank) {
            postOnPort<CaptureSurfaceToEditorMessage>(conn.port, {
              kind: 'capture:result',
              requestId: msg.requestId,
              frameBackground: bg,
              outcome: {
                status: 'failed',
                reason: renderedSomething ? 'blank' : 'error',
                message: `diffRatio=${result.diffRatio}`,
              },
            })
            return
          }

          postOnPort<CaptureSurfaceToEditorMessage>(conn.port, {
            kind: 'capture:result',
            requestId: msg.requestId,
            frameBackground: bg,
            outcome: {
              status: 'ok',
              blob: result.blob,
              width: result.width,
              height: result.height,
            },
          })
        })()
      }
    })
  }, [conn])

  if (!init) return null

  return (
    <StaticCanvasDesignSystemProvider themeMode={init.themeMode}>
      <CaptureRigInnerFrame
        key={`${init.adapter.id}:${init.framework}`}
        adapter={init.adapter}
        framework={init.framework}
        onReady={handleReady}
        pushCodeRef={pushCodeRef}
      />
    </StaticCanvasDesignSystemProvider>
  )
}

const CaptureRigInnerFrame: React.FC<{
  adapter: DesignSystemAdapter
  framework: 'react' | 'vue'
  onReady: (payload: IframeReadyPayload | null) => void
  pushCodeRef: React.MutableRefObject<(code: string) => void>
}> = ({ adapter, framework, onReady, pushCodeRef }) => {
  const [code, setCode] = useState(framework === 'vue' ? IDLE_VUE : IDLE_REACT)
  pushCodeRef.current = setCode
  return (
    <IframeStateFrame
      codeToRender={code}
      stateId="palette-capture"
      adapter={adapter}
      selectedElementIds={EMPTY_IDS}
      hoveredElementId={null}
      onReady={onReady}
      framework={framework}
    />
  )
}
