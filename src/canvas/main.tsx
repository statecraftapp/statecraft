// Canvas bundle entry. Boots inside the cross-origin canvas iframe embedded
// by the editor at `canvas.localhost:6311` (and `canvas.localhost:4201`
// in dev). Performs the bridge handshake, wires the Y.Doc bridge, then
// hands off to the React tree in `CanvasApp.tsx`.
//
// Real Canvas / frame-host components move in under phases 5b–5d of the
// canvas-isolation migration.

import React from 'react'
import ReactDOM from 'react-dom/client'
import { initCanvasBridge, publishCanvasPorts, type CanvasBridgePorts } from '../bridge/canvasBridge'
import { postOnPort, type CommandPortMessage } from '../bridge/protocol'
import { attachCanvasYDoc } from './useCanvasYDoc'
import { attachErrorBridge } from './attachErrorBridge'
import { CanvasApp } from './CanvasApp'
import { CanvasCaptureSurface, CanvasPlaySurface, CanvasTileSurface } from './PreviewSurfaces'
import { installBackspaceNavGuard } from '../lib/backspaceNavGuard'
// <UiRoot> loads the design tokens and the dark / light @media rules. Without
// it every `var(--…)` in App.css resolves to nothing, which is why canvas
// chrome once looked off-colour.
import { UiRoot } from '../ui/Root/Root'
import { CanvasBootShell } from '../ui/Canvas/Canvas'
import '../index.css'

const rootEl = document.getElementById('root')
if (!rootEl) {
  throw new Error('[canvas] missing #root element')
}

const reactRoot = ReactDOM.createRoot(rootEl)

// The canvas is a cross-origin subframe: Backspace pressed here (outside a text
// field) would navigate the top-level desktop WKWebView "back", so guard this
// document too. No-op in normal browsers. See the guard's docs.
installBackspaceNavGuard()

const surfaceParam = new URLSearchParams(window.location.search).get('surface')

if (surfaceParam === 'play' || surfaceParam === 'tile' || surfaceParam === 'capture') {
  // Single-frame preview surface (`PlayRoute`, `PaletteTilePreview`,
  // `paletteCaptureRig`). Keep the wrapper document transparent and pinned to
  // `color-scheme: light` so the editor's artboard / slot background behind the
  // iframe shows through without Chrome painting an opaque dark canvas (#35).
  document.documentElement.style.cssText =
    'margin:0;padding:0;width:100%;height:100%;background:transparent;color-scheme:light;overflow:hidden;'
  document.body.style.cssText =
    'margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;'
  rootEl.style.cssText = 'width:100%;height:100%;'

  const Surface =
    surfaceParam === 'play'
      ? CanvasPlaySurface
      : surfaceParam === 'tile'
        ? CanvasTileSurface
        : CanvasCaptureSurface

  reactRoot.render(
    <React.StrictMode>
      <Surface />
    </React.StrictMode>,
  )
} else {
function renderBootShell(message: string) {
  // Intentionally near-empty: the boot shell fills the iframe for the
  // 0–few-hundred-ms window before the Y.Doc finishes its initial sync
  // and Canvas takes over. It renders only a discreet status line in the
  // bottom-left, so a normal-speed load looks the same as going straight
  // to the canvas background while slow loads still show feedback. An
  // earlier version rendered a centred "Statecraft canvas" title that
  // flashed visibly.
  reactRoot.render(
    <React.StrictMode>
      <UiRoot>
        <CanvasBootShell message={message} />
      </UiRoot>
    </React.StrictMode>,
  )
}

renderBootShell('connecting to editor…')

// Cleanups for the currently-wired ports. On a re-handshake (a fresh
// `sc:init` re-pointing us onto new ports, issue #227) we tear the old
// bridges down before attaching to the new ports so we don't leave dead
// listeners on the closed port halves.
let detachYDoc: (() => void) | null = null
let detachErrorBridge: (() => void) | null = null

// Attach every canvas-side bridge to a port set. Re-invocable: called once
// from the initial handshake and again from `onReinit` when the editor
// re-sends INIT to this same canvas instance. CanvasApp itself mounts
// exactly once (below); its providers re-subscribe through
// `publishCanvasPorts`, so re-pointing the ports re-syncs the tree in place.
function wirePorts(ports: CanvasBridgePorts) {
  detachYDoc?.()
  detachErrorBridge?.()

  postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'boot-complete' })

  // Publish ports for canvas-side providers (DS adapter bridge,
  // presence consumer, error reporter, etc.) to subscribe to.
  publishCanvasPorts(ports)

  detachYDoc = attachCanvasYDoc({ docPort: ports.docPort })

  // Forward canvas-side runtime errors to the editor over the errorPort.
  // The editor's stateRenderStatusReporter does the Backend round-trip.
  detachErrorBridge = attachErrorBridge({ errorPort: ports.errorPort })
}

initCanvasBridge({
  onRetry: (attempt) => {
    // Surface "still connecting" in the boot shell while we wait.
    // Once init arrives we render CanvasApp and never overwrite again.
    if (attempt > 1) renderBootShell(`connecting to editor… (attempt ${attempt})`)
  },
  // A re-sent INIT re-points us onto fresh ports without remounting
  // CanvasApp. Re-attaching the ydoc briefly nulls `project` (a
  // one-round-trip "awaiting initial sync…" flash) and re-syncs from the
  // authoritative parent.
  onReinit: ({ ports }) => {
    wirePorts(ports)
  },
})
  .then(({ ports }) => {
    wirePorts(ports)

    // Hand off to React. CanvasApp subscribes to the Y.Doc via
    // `useCanvasProject` and re-renders on every update. We mount once
    // and never replace this tree: initCanvasBridge no longer rejects
    // (it retries indefinitely), and a re-handshake re-points the ports
    // in place rather than remounting.
    reactRoot.render(
      <React.StrictMode>
        <UiRoot>
          <CanvasApp />
        </UiRoot>
      </React.StrictMode>,
    )
  })
  .catch((err) => {
    // Should only fire on a structural bug (e.g. init message with
    // wrong port count). The retry loop itself never rejects on
    // timeout, so the user no longer sees a failure shell from slow
    // editor mounts or transient idle.
    console.error('[canvas] handshake structural error', err)
    renderBootShell(`handshake error: ${(err as Error).message}`)
  })
}
