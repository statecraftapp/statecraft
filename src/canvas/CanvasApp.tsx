import { useCallback, useEffect, useState } from 'react'
import { CanvasProjectProvider, useProject } from './contexts/CanvasProjectContext'
import { CanvasDesignSystemProvider } from './contexts/CanvasDesignSystemContext'
import { CanvasPresenceProvider } from './contexts/CanvasPresenceContext'
import { Canvas } from './Canvas'
import { getActiveCanvasPortsCanvasSide, subscribeCanvasPortsCanvasSide } from '../bridge/canvasBridge'
import { onPortMessage, postOnPort, type CommandPortMessage } from '../bridge/protocol'
import { getStateFrame } from '../utils/canvasDragRegistry'
import { CanvasBootShell, CanvasDocument } from '../ui/Canvas/Canvas'
// The legacy class layer stays loaded until the last canvas-bundle consumer of
// a legacy class (CommentThread, FrameSizeInput, LengthInput at HEAD) is on
// src/ui. Canvas chrome in this directory no longer uses it.
import '../App.css'

/**
 * Root component of the canvas bundle's React tree.
 *
 * Boots the canvas-side Project / DesignSystem / Presence contexts,
 * then mounts the canvas-bundle copy of `<Canvas />`. A thin diagnostic
 * status strip overlays the top so we can see bridge state during the
 * migration; removed once 5d-step4 flips the editor to full mode.
 */
export function CanvasApp() {
  return (
    <CanvasProjectProvider>
      <CanvasDesignSystemProvider>
        <CanvasPresenceProvider>
          <CanvasShell />
        </CanvasPresenceProvider>
      </CanvasDesignSystemProvider>
    </CanvasProjectProvider>
  )
}

function CanvasShell() {
  const { projects, activeProjectId } = useProject()
  const project = projects.find((p) => p.id === activeProjectId) ?? null

  // Capture Canvas's internal zoom controls so inbound zoom-* commands
  // from the editor toolbar can invoke them, and emit zoom-changed
  // events so the toolbar's percentage display stays in sync.
  const [centerOnFrameFn, setCenterOnFrameFn] =
    useState<((frameId: string, targetScale?: number) => void) | null>(null)
  const [centerOnElementFn, setCenterOnElementFn] =
    useState<((stateId: string, pid: string, targetScale?: number) => void) | null>(null)
  const [zoomInFn, setZoomInFn] = useState<(() => void) | null>(null)
  const [zoomOutFn, setZoomOutFn] = useState<(() => void) | null>(null)
  const [resetZoomFn, setResetZoomFn] = useState<(() => void) | null>(null)

  const handleCenterOnFrameReady = useCallback(
    (fn: (frameId: string, targetScale?: number) => void) => {
      setCenterOnFrameFn(() => fn)
    },
    [],
  )
  const handleCenterOnElementReady = useCallback(
    (fn: (stateId: string, pid: string, targetScale?: number) => void) => {
      setCenterOnElementFn(() => fn)
    },
    [],
  )
  const handleZoomInReady = useCallback((fn: () => void) => {
    setZoomInFn(() => fn)
  }, [])
  const handleZoomOutReady = useCallback((fn: () => void) => {
    setZoomOutFn(() => fn)
  }, [])
  const handleResetZoomReady = useCallback((fn: () => void) => {
    setResetZoomFn(() => fn)
  }, [])

  // Emit zoom-changed on every scale update so the editor toolbar's
  // zoom percent display tracks the canvas. Posting only fires when a
  // canvas port is live; the singleton accessor sidesteps stale port
  // references after a re-handshake.
  const handleZoomChange = useCallback((scale: number) => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (!ports) return
    postOnPort<CommandPortMessage>(ports.commandPort, {
      kind: 'zoom-changed',
      scale,
    })
  }, [])

  // Notify the editor when frames have finished rendering so it can
  // drop its CanvasLoadingOverlay. Without this signal the editor
  // hides the overlay as soon as the project is hydrated, long before
  // the iframe has painted, leaving the user staring at the iframe's
  // own loading shells.
  const handleAllFramesReady = useCallback(() => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (!ports) return
    postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'canvas-ready' })
  }, [])

  // Stream the per-frame ready count to the editor so its overlay can
  // render "Rendering states (n/m)…" while frames are still booting.
  // Terminal `allFramesReady` still flows through the message above.
  const handleFrameProgress = useCallback((ready: number, total: number) => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (!ports) return
    postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'frame-ready-progress', ready, total })
  }, [])

  // Subscribe to inbound zoom commands + scroll-to-state. One effect
  // wires all command-port handlers; resubscribes whenever any of the
  // captured fns change (so closures see the latest).
  useEffect(() => {
    let stopInbound: (() => void) | null = null
    const unsub = subscribeCanvasPortsCanvasSide((ports) => {
      stopInbound?.()
      stopInbound = null
      if (!ports) return
      stopInbound = onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
        if (msg.kind === 'scroll-to-state' && centerOnFrameFn) {
          centerOnFrameFn(msg.stateId, msg.targetScale)
        } else if (msg.kind === 'scroll-to-element' && centerOnElementFn) {
          centerOnElementFn(msg.stateId, msg.pid, msg.targetScale)
        } else if (msg.kind === 'zoom-in' && zoomInFn) {
          zoomInFn()
        } else if (msg.kind === 'zoom-out' && zoomOutFn) {
          zoomOutFn()
        } else if (msg.kind === 'reset-zoom' && resetZoomFn) {
          resetZoomFn()
        } else if (msg.kind === 'request-frame-style') {
          // The editor's Properties inspector cannot reach into a state frame
          // (cross-origin iframe), so it asks. Always reply, including when the
          // frame or element is absent: the editor keys pending requests by
          // `requestId`, and a dropped reply would leave one hanging forever.
          const frame = getStateFrame(msg.stateId)
          const result = frame?.readStyle?.({
            elementId: msg.elementId,
            properties: msg.properties,
            probeClasses: msg.probeClasses,
          })
          postOnPort<CommandPortMessage>(ports.commandPort, {
            kind: 'frame-style-result',
            requestId: msg.requestId,
            found: result?.found ?? false,
            computed: result?.computed ?? {},
            probed: result?.probed ?? {},
          })
        }
      })
    })
    return () => {
      stopInbound?.()
      unsub()
    }
  }, [centerOnFrameFn, centerOnElementFn, zoomInFn, zoomOutFn, resetZoomFn])

  if (!project) {
    // Visually quiet placeholder while the bridged Y.Doc finishes its
    // initial sync. Same shape as the bootShell in main.tsx: only a
    // discreet bottom-left status line, so the transition to a rendered
    // canvas reads as a fade-in rather than swapping branded screens.
    return (
      <CanvasBootShell message="awaiting initial sync…" />
    )
  }

  // No status strip and no flex frame wrapper: the Canvas component handles
  // its own layout (`flex: 1` against its parent). Wrap it in a single
  // 100vh × 100vw flex column so the iframe's viewport gives Canvas the
  // full canvas-area dimensions.
  return (
    <CanvasDocument>
      <Canvas
        showTransitions={true}
        onZoomChange={handleZoomChange}
        onResetZoomReady={handleResetZoomReady}
        onZoomInReady={handleZoomInReady}
        onZoomOutReady={handleZoomOutReady}
        onCenterOnFrameReady={handleCenterOnFrameReady}
        onCenterOnElementReady={handleCenterOnElementReady}
        onAllFramesReady={handleAllFramesReady}
        onFrameProgress={handleFrameProgress}
        viewerWidthOverride={null}
      />
    </CanvasDocument>
  )
}
