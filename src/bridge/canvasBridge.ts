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
 * Post ready to the parent and resolve when init arrives.
 *
 * No timeout: the canvas keeps re-announcing readiness on an interval
 * until the editor responds. This is robust against:
 *   - editor mounting CanvasIframe slower than the canvas booting
 *     (initial-load race);
 *   - editor remounting CanvasIframe (project switch) while the canvas
 *     iframe was idle and missed the new useEffect's listener
 *     installation;
 *   - the editor's useEffect deps changing mid-flight (origin shift in
 *     dev between editor.localhost / localhost / 127.0.0.1).
 *
 * The previous behaviour rejected after 10s, and main.tsx's `.catch`
 * then replaced the working canvas tree with a "handshake failed" shell,
 * destroying user state for what is almost always a transient issue. So we
 * wait indefinitely and let the boot shell stay up (or, if the canvas
 * already mounted, no-op subsequent handshakes; see main.tsx's mounted-once
 * gate).
 *
 * Posting continues after settling: the interval slows from 250ms to a 5s
 * heartbeat. The editor's instanceId dedupe ignores these in the happy
 * path; they are the recovery signal when the editor's bridge state resets
 * out from under us (HMR / Fast Refresh wiping the useCanvasBridge closure
 * without remounting the iframe). The promise still resolves after the
 * first INIT so callers proceed normally; the heartbeat is a side-effect
 * that outlives the promise.
 *
 * `onRetry` fires each interval tick so the caller can surface "still
 * waiting…" UX if desired; default is silent retry.
 *
 * `onReinit` fires when a second or later `sc:init` arrives after the
 * promise has already resolved. This happens when the editor rebuilds its
 * port set and re-sends INIT to the same, still-mounted canvas instance
 * (React StrictMode double-mount, an HMR closure reset, or any
 * `useCanvasBridge` effect re-run). Ignoring it would strand the two sides
 * on mismatched port pairs (issue #227), so instead we close the stale port
 * halves, adopt the new ports, and hand them to `onReinit` so the caller can
 * re-wire (`main.tsx`'s `wirePorts`). Every canvas consumer already
 * re-subscribes through `publishCanvasPorts`, so re-pointing is safe.
 */
export function initCanvasBridge(
  options: {
    retryIntervalMs?: number
    onRetry?: (attempt: number) => void
    onReinit?: (result: CanvasBootResult) => void
  } = {},
): Promise<CanvasBootResult> {
  // 250ms is a compromise: the canvas's first ready post races against
  // the editor's useEffect attaching its message listener. If the canvas
  // wins (iframe boots fast / editor React tree is slow), the first ready
  // is dropped, and without retries the handshake stalls. It was 1500ms
  // originally, which produced visibly sluggish initial loads in prod.
  // 250ms is close to indistinguishable from a same-tick handshake while
  // staying well below any "post-message bus is saturated" concern.
  const retryIntervalMs = options.retryIntervalMs ?? 250
  // Slow keep-alive after handshake completes, trading recovery latency
  // against steady-state postMessage traffic. 5s means up to ~5s for the
  // editor to re-bridge after HMR, at a cost of 12 ignored posts/min in
  // the happy path (negligible for same-process postMessage).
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

      // Re-INIT: the editor rebuilt its ports and re-sent INIT to this same
      // canvas instance. Adopt the new ports (closing the stale halves) and
      // let the caller re-wire. The promise has already resolved, so this
      // flows through onReinit rather than resolve. The earlier
      // `if (settled) return` dropped the re-INIT and left the two sides on
      // mismatched port pairs (issue #227).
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
