/**
 * Parent-side wrapper around the cross-origin canvas iframe.
 *
 * Renders an iframe at the canvas origin (e.g. canvas.localhost:6311),
 * runs the bridge handshake via `useCanvasBridge`, and exposes the parent
 * halves of the five MessageChannel ports through `onReady`. The rest of
 * the editor (ProjectContext for yjs / selection, presence consumer,
 * stateRenderStatusReporter, command senders) hooks into those ports.
 *
 * The iframe carries `sandbox="allow-scripts allow-same-origin"`. The
 * different-origin URL is the actual security boundary (canvas can't reach
 * window.parent.location or auth tokens); the sandbox attr is
 * belt-and-braces.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useCanvasBridge, setCanvasIframeEl, type CanvasBridgePorts } from '../bridge/parentBridge'
import { getCanvasOrigin } from '../bridge/origins'

/** Connection status surfaced to the editor so it can label the overlay. */
export type CanvasConnectionStatus = 'connecting' | 'reconnecting' | 'connected'

// Watchdog timings. The canvas re-posts READY every 250ms, so the grace
// window only needs to cover "document loaded but the editor accepted no
// READY" (origin/source drop), and a couple of seconds is plenty. The hard
// timeout is the catch-all for "the document never loaded at all" (iframe
// `error` is unreliable for navigations), and backs off so a persistently
// unreachable canvas isn't hammered.
const GRACE_AFTER_LOAD_MS = 2500
const HARD_TIMEOUT_BASE_MS = 8000
const HARD_TIMEOUT_STEP_MS = 4000
const HARD_TIMEOUT_MAX_MS = 30000

interface Props {
  projectId: string | null
  onReady?: (ports: CanvasBridgePorts) => void
  /**
   * Notified whenever the connection status changes. `App` maps
   * `reconnecting` into an honest "Reconnecting to canvas…" overlay label
   * so an auto-reload loop doesn't look like a frozen "Connecting canvas…".
   * Informational only, never a control.
   */
  onStatusChange?: (status: CanvasConnectionStatus) => void
  /**
   * Display mode:
   *   - `full`    : occupy the parent layout slot (production mode after 5d).
   *   - `preview` : fixed-position thumbnail in the bottom-right corner
   *                 (used during the incremental migration so the canvas
   *                 React tree is visually inspectable without
   *                 displacing the legacy in-tree Canvas).
   *   - `hidden`  : mounted off-screen, used by the bridge handshake
   *                 probe before any rendering moves over.
   */
  mode?: 'full' | 'preview' | 'hidden'
  /** Deprecated alias for `mode='hidden'`. */
  hidden?: boolean
}

export function CanvasIframe({ projectId, onReady, onStatusChange, mode, hidden }: Props) {
  const effectiveMode: 'full' | 'preview' | 'hidden' =
    mode ?? (hidden ? 'hidden' : 'full')
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const { ports, generation } = useCanvasBridge({ iframeRef, projectId })

  // Bumped by the watchdog to force React to re-navigate the iframe when a
  // connect stalls. The parent can't call `iframe.contentWindow.location
  // .reload()` (throws cross-origin), so we append the nonce to `src` as
  // `_r`. The canvas reads only `projectId` and ignores it, origin checks
  // compare origins rather than the query, and changing `src` does not re-run
  // `useCanvasBridge`'s effect (deps `[iframeRef, projectId]`), so the live
  // listener stays attached and the reloaded canvas's next READY handshakes
  // normally. See issue #227.
  const [reloadNonce, setReloadNonce] = useState(0)

  // Reset the reload counter when the project changes. A render-time guard
  // (mirrors App.tsx's `trackedProjectId` pattern) so we don't carry a stale
  // backoff/label into a fresh project's connect.
  const [trackedProjectId, setTrackedProjectId] = useState<string | null>(projectId)
  if (trackedProjectId !== projectId) {
    setTrackedProjectId(projectId)
    setReloadNonce(0)
  }

  const src = useMemo(() => {
    const origin = getCanvasOrigin()
    const params = new URLSearchParams()
    if (projectId) params.set('projectId', projectId)
    if (reloadNonce > 0) params.set('_r', String(reloadNonce))
    return `${origin}/?${params.toString()}`
  }, [projectId, reloadNonce])

  useEffect(() => {
    if (ports && onReady) {
      onReady(ports)
    }
  }, [ports, generation, onReady])

  // Report connection status to the editor. `connected` once ports land;
  // `reconnecting` once we've auto-reloaded at least once; `connecting`
  // otherwise (including the fresh first attempt of a new project).
  useEffect(() => {
    if (!onStatusChange) return
    onStatusChange(ports ? 'connected' : reloadNonce > 0 ? 'reconnecting' : 'connecting')
  }, [ports, reloadNonce, onStatusChange])

  // ---- Watchdog: reload the iframe until it connects, invisibly. ----
  // Refs so React StrictMode's double-invoke of the effect can't double-fire
  // a reload, and so the `onLoad` handler (which fires outside the effect
  // cycle) reads live values.
  const portsRef = useRef(ports)
  portsRef.current = ports
  const reloadNonceRef = useRef(reloadNonce)
  reloadNonceRef.current = reloadNonce
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The nonce a reload has already been requested for, so grace + hard
  // timers (or a StrictMode re-invoke) can't stack two increments for the
  // same attempt and skip a backoff step.
  const reloadRequestedForRef = useRef(-1)

  const clearWatchdogTimers = useCallback(() => {
    if (graceTimerRef.current) { clearTimeout(graceTimerRef.current); graceTimerRef.current = null }
    if (hardTimerRef.current) { clearTimeout(hardTimerRef.current); hardTimerRef.current = null }
  }, [])

  const requestReload = useCallback(() => {
    if (portsRef.current) return
    if (reloadRequestedForRef.current === reloadNonceRef.current) return
    reloadRequestedForRef.current = reloadNonceRef.current
    clearWatchdogTimers()
    const next = reloadNonceRef.current + 1
    // Dev-only nudge: after a couple of failed reloads the likely cause in
    // local dev is the canvas dev server being down. Console guidance only.
    if (import.meta.env.DEV && next >= 2) {
      console.warn(
        `[editor] canvas iframe (${getCanvasOrigin()}) not connecting after ${next} attempts — is \`npm run dev:canvas\` running?`,
      )
    }
    setReloadNonce((n) => n + 1)
  }, [clearWatchdogTimers])

  // Hard timeout, re-armed on every [projectId, reloadNonce, ports] change.
  // Covers "the document never loaded at all". Backs off with each reload
  // (8 → 12 → 16 … capped 30s) and retries indefinitely, with no maximum and
  // no "failed" dead-end. Whenever the cause clears, the next reload connects.
  const lastWatchedProjectIdRef = useRef<string | null>(projectId)
  useEffect(() => {
    clearWatchdogTimers()
    if (lastWatchedProjectIdRef.current !== projectId) {
      lastWatchedProjectIdRef.current = projectId
      reloadRequestedForRef.current = -1
    }
    if (!projectId) return
    if (ports) {
      // Connected, so nothing to watch. Reset the per-attempt guard so a later
      // disconnect (project switch resets nonce to 0) can reload again.
      reloadRequestedForRef.current = -1
      return
    }
    const backoff = Math.min(
      HARD_TIMEOUT_MAX_MS,
      HARD_TIMEOUT_BASE_MS + reloadNonce * HARD_TIMEOUT_STEP_MS,
    )
    hardTimerRef.current = setTimeout(requestReload, backoff)
    return clearWatchdogTimers
  }, [projectId, reloadNonce, ports, clearWatchdogTimers, requestReload])

  // Grace-after-load: the iframe document loaded, but if no READY is accepted
  // within the grace window (silent origin/source drop) reload. Safe because
  // the canvas re-posts READY every 250ms and the editor sets `ports` on
  // receipt, so a healthy canvas beats this timer comfortably.
  const handleLoad = useCallback(() => {
    if (portsRef.current) return
    if (graceTimerRef.current) clearTimeout(graceTimerRef.current)
    graceTimerRef.current = setTimeout(requestReload, GRACE_AFTER_LOAD_MS)
  }, [requestReload])

  // Publish the iframe element so host-side drag surfaces (component palette)
  // can read its bounding rect to map pointer coords into iframe-content space.
  useEffect(() => {
    setCanvasIframeEl(iframeRef.current)
    return () => setCanvasIframeEl(null)
  }, [])

  const iframeStyle: React.CSSProperties =
    effectiveMode === 'hidden'
      ? {
          position: 'absolute',
          width: 1,
          height: 1,
          left: -9999,
          top: -9999,
          border: 0,
          pointerEvents: 'none',
        }
      : effectiveMode === 'preview'
        ? {
            position: 'fixed',
            right: 16,
            bottom: 16,
            width: 'min(70vw, 960px)',
            height: 'min(65vh, 720px)',
            border: '1px solid var(--line)',
            borderRadius: 6,
            boxShadow: 'var(--shadow-window)',
            zIndex: 9999,
            background: 'var(--ink-0)',
          }
        : { width: '100%', height: '100%', border: 0, display: 'block' }

  return (
    <iframe
      ref={iframeRef}
      src={src}
      // a11y: iframes need a non-empty accessible name. `aria-label`
      // satisfies AT requirements (screen readers announce it) without
      // the `title` attribute's UA hover-tooltip behaviour. An earlier
      // `title="Canvas"` showed up as a mouseover bubble in Firefox and
      // Chrome on hover-over-iframe, which was distracting on a working
      // canvas the user was actively pointing at.
      aria-label="Canvas"
      sandbox="allow-scripts allow-same-origin"
      style={iframeStyle}
      onLoad={handleLoad}
    />
  )
}
