/**
 * Canvas side of the editor ↔ canvas bridge.
 *
 * Boots from `src/canvas/main.tsx`:
 *   1. Post `sc:canvas-ready` to the editor (window.parent).
 *   2. Await `sc:init` carrying five MessagePorts and the projectId.
 *   3. Resolve with the ports + projectId; the caller wires them to the
 *      canvas-side Y.Doc, error capture, etc.
 *
 * Origin discipline: outbound posts target the editor origin (build-time
 * env var). Inbound messages are filtered by `event.origin` and
 * `event.source` so a third-party cross-origin frame loaded into the canvas
 * tab somehow can't masquerade as the editor.
 */

import {
  HANDSHAKE_INIT,
  HANDSHAKE_READY,
  type HandshakeInitMessage,
  type HandshakeReadyMessage,
} from './protocol'
import { getEditorOrigin, UNKNOWN_ORIGIN } from './origins'

export interface CanvasBridgePorts {
  docPort: MessagePort
  selectionPort: MessagePort
  presencePort: MessagePort
  errorPort: MessagePort
  commandPort: MessagePort
}

export interface CanvasBootResult {
  ports: CanvasBridgePorts
  projectId: string
}

// Module-level singleton + subscription for the canvas-side ports.
// Mirrors `subscribeCanvasPorts` on the editor side. main.tsx publishes
// after `initCanvasBridge` resolves; CanvasApp providers subscribe so
// they can wire feature-specific ports (DS adapter, presence, error
// reporting) without main.tsx threading every port through props.
let _activePorts: CanvasBridgePorts | null = null
const _portSubscribers = new Set<(ports: CanvasBridgePorts | null) => void>()

// Generated once per canvas main.tsx execution. Stamped on every
// outbound HANDSHAKE_READY so the editor can dedupe duplicates from
// this same instance vs. fresh broadcasts after an iframe reload. A
// project switch reloads the iframe via src change, which re-runs this
// module and mints a new id. The editor sees the new id and drops the
// prior ports to re-handshake.
const INSTANCE_ID = crypto.randomUUID()

export function publishCanvasPorts(ports: CanvasBridgePorts | null): void {
  _activePorts = ports
  for (const sub of _portSubscribers) {
    try { sub(ports) } catch (err) { console.error('[canvas-bridge] subscriber threw', err) }
  }
}

export function getActiveCanvasPortsCanvasSide(): CanvasBridgePorts | null {
  return _activePorts
}

/** Subscribe to canvas-side port availability. Fires immediately with the current value. */
export function subscribeCanvasPortsCanvasSide(
  cb: (ports: CanvasBridgePorts | null) => void,
): () => void {
  _portSubscribers.add(cb)
  cb(_activePorts)
  return () => { _portSubscribers.delete(cb) }
}

/**
 * Posts `sc:canvas-ready` to the parent and resolves when `sc:init` arrives.
 *
 * Retries with no timeout (avoiding transient initial-load, remount, and
 * dev-origin races). After settling, slows from `retryIntervalMs` to a 5s
 * heartbeat so the editor can re-bridge after HMR or closure resets (normal
 * heartbeats are deduped by `instanceId`).
 *
 * `onRetry` fires pre-settle only. `onReinit` fires on subsequent `sc:init`
 * messages post-settle, closing stale ports before adopting the new set.
 */
export function initCanvasBridge(
  options: {
    retryIntervalMs?: number
    onRetry?: (attempt: number) => void
    onReinit?: (result: CanvasBootResult) => void
  } = {},
): Promise<CanvasBootResult> {
  // Fast retry pre-settle so an early ready post that races the editor's
  // listener doesn't stall initial load.
  const retryIntervalMs = options.retryIntervalMs ?? 250
  // Slow keep-alive post-settle for HMR / closure-reset recovery.
  const heartbeatIntervalMs = 5000

  return new Promise<CanvasBootResult>((resolve, reject) => {
    const expectedOrigin = getEditorOrigin()
    let settled = false
    let attempt = 0
    let interval: ReturnType<typeof setInterval>
    // The port set we're currently handshaked on. Held so a re-INIT can
    // close the stale halves before adopting the new ones; otherwise the
    // old MessagePorts leak and keep buffering messages nobody reads.
    let currentPorts: CanvasBridgePorts | null = null

    function closePorts(p: CanvasBridgePorts | null) {
      if (!p) return
      p.docPort.close()
      p.selectionPort.close()
      p.presencePort.close()
      p.errorPort.close()
      p.commandPort.close()
    }

    function onMessage(event: MessageEvent) {
      // The canvas iframe's parent must be the editor.
      if (event.source !== window.parent) return
      // expectedOrigin === '*' means we have not pinned the editor's
      // origin, so accept any source. In normal operation this is a
      // concrete origin from the env var.
      if (expectedOrigin !== UNKNOWN_ORIGIN && event.origin !== expectedOrigin) return

      const data = event.data as HandshakeInitMessage | undefined
      if (!data || data.type !== HANDSHAKE_INIT) return
      if (!Array.isArray(data.ports) || data.ports.length !== 5) {
        // Only fail the bootstrap promise pre-settle; a malformed re-INIT
        // after we're already connected is ignored (the promise is long
        // resolved and tearing down would kill the live heartbeat).
        if (!settled) {
          reject(new Error('[canvas-bridge] init message missing 5 ports'))
          teardown()
        }
        return
      }

      const [docPort, selectionPort, presencePort, errorPort, commandPort] = data.ports as readonly MessagePort[]
      const nextPorts: CanvasBridgePorts = { docPort, selectionPort, presencePort, errorPort, commandPort }

      if (!settled) {
        settled = true
        currentPorts = nextPorts
        // Resolve the bootstrap promise, but keep the message listener +
        // a slow heartbeat alive so we can re-handshake if the editor's
        // bridge state ever drops (e.g., HMR wiping useCanvasBridge).
        // Stop the fast 250ms probe; start the 5s heartbeat.
        clearInterval(interval)
        interval = setInterval(postReady, heartbeatIntervalMs)
        resolve({ ports: nextPorts, projectId: data.projectId })
        return
      }

      // Re-INIT: editor rebuilt its ports and re-sent INIT to this mounted
      // canvas instance. Close stale halves, adopt the new ports, and notify
      // `onReinit` so consumers re-wire instead of staying on mismatched pairs.
      closePorts(currentPorts)
      currentPorts = nextPorts
      options.onReinit?.({ ports: nextPorts, projectId: data.projectId })
    }

    function teardown() {
      window.removeEventListener('message', onMessage)
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }

    // Always target `UNKNOWN_ORIGIN` ('*') for the ready message:
    // `postMessage` silently drops sends whose target-origin string
    // doesn't match the receiving window's actual origin, and in dev
    // the editor could be served from any of `editor.localhost:4200`,
    // `localhost:4200`, or `127.0.0.1:4200`. The editor verifies
    // `event.origin` against its expected canvas origin on receipt, so
    // this is the standard "loose send, strict receive" pattern.
    function postReady() {
      // Only surface "still connecting" UX pre-settle. After settle the
      // same function is reused as a 5s keep-alive heartbeat, where
      // firing onRetry would have the caller (main.tsx) re-render the
      // boot shell on top of the already-mounted CanvasApp, replacing
      // the working canvas with "connecting to editor… (attempt N)"
      // every heartbeat tick.
      if (!settled) {
        attempt += 1
        options.onRetry?.(attempt)
      }
      const readyMessage: HandshakeReadyMessage = {
        type: HANDSHAKE_READY,
        instanceId: INSTANCE_ID,
      }
      window.parent.postMessage(readyMessage, UNKNOWN_ORIGIN)
    }

    function onVisible() {
      // Tab becoming visible after long idle: re-announce immediately
      // so we don't wait up to the next interval tick. Safe to call
      // post-settle too: the editor's instanceId dedupe drops it if
      // the bridge is still healthy, and accepts it as a re-handshake
      // signal if not.
      if (document.visibilityState === 'visible') postReady()
    }

    window.addEventListener('message', onMessage)
    document.addEventListener('visibilitychange', onVisible)

    postReady()
    interval = setInterval(postReady, retryIntervalMs)
  })
}
