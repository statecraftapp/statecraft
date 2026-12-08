/**
 * Parent (editor) side of the canvas bridge.
 *
 * Owns the MessageChannel lifecycle. Listens for `sc:canvas-ready` from the
 * canvas iframe, then transfers five MessagePorts via `sc:init`. After that,
 * `window.postMessage` is no longer used; the rest of the editor talks to
 * the canvas through the ports exposed by `useCanvasBridge`.
 *
 * The hook is iframe-ref-driven (not URL-driven) so the same component can
 * remount with a new projectId without the editor needing to manage refs by
 * hand.
 */

import { useEffect, useRef, useState } from 'react'
import {
  HANDSHAKE_INIT,
  HANDSHAKE_READY,
  type HandshakeReadyMessage,
  type HandshakeInitMessage,
} from './protocol'
import { getCanvasOrigin } from './origins'

export interface CanvasBridgePorts {
  docPort: MessagePort
  selectionPort: MessagePort
  presencePort: MessagePort
  errorPort: MessagePort
  commandPort: MessagePort
}

export interface CanvasBridgeState {
  ports: CanvasBridgePorts | null
  /** Increments each time a fresh handshake completes (project change → new ports). */
  generation: number
}

// Module-level singleton + subscription for the active canvas ports.
//
// A singleton rather than a context provider, because the canvas iframe is
// rendered deep inside `<ProjectProvider>` (it needs the active project
// id) while consumers like `useProjectYDoc` live inside ProjectContext
// itself and cannot read a context published below them. A singleton
// sidesteps that ordering problem without lifting the iframe up the tree.
// `useCanvasBridge` writes here; readers subscribe via `useCanvasPorts`
// from anywhere.
let _activePorts: CanvasBridgePorts | null = null
const _portSubscribers = new Set<(ports: CanvasBridgePorts | null) => void>()

function publishPorts(ports: CanvasBridgePorts | null): void {
  _activePorts = ports
  for (const sub of _portSubscribers) {
    try {
      sub(ports)
    } catch (err) {
      console.error('[bridge] subscriber threw', err)
    }
  }
}

export function getActiveCanvasPorts(): CanvasBridgePorts | null {
  return _activePorts
}

/** Subscribe to canvas-port availability. Fires immediately with the current value. */
export function subscribeCanvasPorts(
  cb: (ports: CanvasBridgePorts | null) => void,
): () => void {
  _portSubscribers.add(cb)
  cb(_activePorts)
  return () => {
    _portSubscribers.delete(cb)
  }
}

/**
 * The live canvas ports, as React state. This is the reader half of the
 * singleton described above, for components too deep in the tree to be
 * handed them.
 * `PropertiesPanel` uses this to ask the canvas for computed styles.
 */
export function useCanvasPorts(): CanvasBridgePorts | null {
  const [ports, setPorts] = useState<CanvasBridgePorts | null>(null)
  useEffect(() => subscribeCanvasPorts(setPorts), [])
  return ports
}

// Module-level handle to the live canvas <iframe> element, published by
// CanvasIframe on mount. Host-side drag surfaces (e.g. the component palette
// in the properties panel) read its `getBoundingClientRect()` to translate
// host-viewport pointer coords into iframe-content coords before forwarding a
// drag over the command port. The palette lives outside the iframe and would
// otherwise have no way to know where the canvas sits in the page.
let _canvasIframeEl: HTMLIFrameElement | null = null

export function setCanvasIframeEl(el: HTMLIFrameElement | null): void {
  _canvasIframeEl = el
}

export function getCanvasIframeEl(): HTMLIFrameElement | null {
  return _canvasIframeEl
}

interface Options {
  iframeRef: React.RefObject<HTMLIFrameElement | null>
  projectId: string | null
}

export function useCanvasBridge({ iframeRef, projectId }: Options): CanvasBridgeState {
  const [state, setState] = useState<CanvasBridgeState>({ ports: null, generation: 0 })
  // Track the currently-owned ports so we can close them when the iframe
  // remounts (e.g. project change). A stale port would otherwise leak.
  const ownedRef = useRef<CanvasBridgePorts | null>(null)

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe || !projectId) return

    const expectedOrigin = getCanvasOrigin()
    let disposed = false
    // Tracks the canvas-side INSTANCE_ID we last handshaked with. The
    // canvas stamps every READY with this id and keeps emitting them
    // (fast until INIT, then slow heartbeat). Same id = duplicate from
    // the same canvas instance → ignore so we don't churn port sets.
    // Different id = the canvas iframe reloaded (project switch reloads
    // it via src change, etc.) → close prior ports and re-handshake.
    //
    // Resets to null naturally on useEffect re-run (projectId change),
    // so the first READY in a new closure always handshakes.
    let lastInstanceId: string | null = null

    // A dropped `sc:*` handshake message (origin or source mismatch) means
    // the canvas is posting READY somewhere the editor will never accept it,
    // one silent cause of the "Connecting canvas…" forever-hang (issue
    // #227). Log it once per mount so a 250ms-cadence flood doesn't spam the
    // console.
    let reportedDrop = false
    const reportDropOnce = (reason: string, extra: Record<string, unknown>) => {
      if (reportedDrop) return
      reportedDrop = true
      console.warn(`[bridge] dropped canvas handshake message (${reason})`, extra)
    }

    const closeOwned = () => {
      const owned = ownedRef.current
      if (!owned) return
      owned.docPort.close()
      owned.selectionPort.close()
      owned.presencePort.close()
      owned.errorPort.close()
      owned.commandPort.close()
      ownedRef.current = null
      publishPorts(null)
    }

    function onMessage(event: MessageEvent) {
      if (disposed) return
      // Origin discipline: ignore anything not from the canvas origin.
      if (event.origin !== expectedOrigin) {
        // Skip routine traffic from extensions / devtools so the console
        // isn't flooded; log only when a candidate (sc:* type) is dropped.
        const d = event.data as { type?: string } | undefined
        if (d && typeof d.type === 'string' && d.type.startsWith('sc:')) {
          console.warn('[editor] dropped sc:* message (origin mismatch)', {
            gotOrigin: event.origin,
            expected: expectedOrigin,
            type: d.type,
          })
          reportDropOnce('origin mismatch', {
            gotOrigin: event.origin,
            expected: expectedOrigin,
            type: d.type,
          })
        }
        return
      }
      // Source discipline: only accept messages from this iframe's own
      // contentWindow, so a different cross-origin iframe at the same
      // origin cannot impersonate the canvas.
      if (event.source !== iframe?.contentWindow) {
        const d = event.data as { type?: string } | undefined
        if (d && typeof d.type === 'string' && d.type.startsWith('sc:')) {
          console.warn('[editor] dropped sc:* message (source mismatch)')
          reportDropOnce('source mismatch', { type: d.type })
        }
        return
      }

      const data = event.data as HandshakeReadyMessage | undefined
      if (!data || data.type !== HANDSHAKE_READY) return

      // Dedupe duplicate READYs from the same canvas instance. Without
      // this gate, a READY arriving between our INIT send and the
      // canvas's INIT receipt would tear down the just-built port set
      // and create a fresh one. The canvas only honours its first INIT,
      // so the two sides would end up holding different port pairs and
      // every subsequent message would go nowhere.
      if (data.instanceId === lastInstanceId) return
      lastInstanceId = data.instanceId

      closeOwned()

      const docChannel = new MessageChannel()
      const selectionChannel = new MessageChannel()
      const presenceChannel = new MessageChannel()
      const errorChannel = new MessageChannel()
      const commandChannel = new MessageChannel()

      const parentPorts: CanvasBridgePorts = {
        docPort: docChannel.port1,
        selectionPort: selectionChannel.port1,
        presencePort: presenceChannel.port1,
        errorPort: errorChannel.port1,
        commandPort: commandChannel.port1,
      }
      ownedRef.current = parentPorts

      const initMessage: HandshakeInitMessage = {
        type: HANDSHAKE_INIT,
        projectId: projectId!,
        ports: [
          docChannel.port2,
          selectionChannel.port2,
          presenceChannel.port2,
          errorChannel.port2,
          commandChannel.port2,
        ] as const,
      }

      iframe!.contentWindow?.postMessage(
        initMessage,
        expectedOrigin,
        [
          docChannel.port2,
          selectionChannel.port2,
          presenceChannel.port2,
          errorChannel.port2,
          commandChannel.port2,
        ],
      )

      publishPorts(parentPorts)
      setState((prev) => ({ ports: parentPorts, generation: prev.generation + 1 }))
    }

    window.addEventListener('message', onMessage)
    return () => {
      disposed = true
      window.removeEventListener('message', onMessage)
      closeOwned()
      setState({ ports: null, generation: 0 })
    }
  }, [iframeRef, projectId])

  return state
}
