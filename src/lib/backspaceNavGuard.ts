// Stop Backspace from navigating the history "back" (issue #221 desktop shell).
//
// WebKit, and therefore the macOS WKWebView the desktop app embeds, still
// treats Backspace pressed outside a text field as "go back in history", which
// silently discards editor state (the user reported this as pressing Backspace
// acting like a browser back button). Chrome, Firefox and Safari all removed
// this behaviour years ago, so in a normal browser this guard is a harmless
// no-op. We therefore install it unconditionally rather than sniffing for the
// desktop host: Tauri's injected globals aren't reliably present inside the
// cross-origin canvas iframe and the srcdoc state frames, and the fix has to
// run in whichever document owns the focus when Backspace is pressed.
//
// The guard calls preventDefault and never stopPropagation, so the canvas's
// own Backspace-to-delete handlers still run. It suppresses the browser's
// default navigation and nothing else. Editable focus (INPUT / TEXTAREA /
// SELECT / contentEditable) is left untouched so Backspace deletes text as
// normal.

import { isEditableTarget } from './isEditableTarget'

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Backspace') return
  if (isEditableTarget(e.target)) return
  e.preventDefault()
}

/**
 * Install the Backspace-back guard on a window. Returns a disposer. Idempotent
 * per window (the same handler reference de-dupes if called twice). Capture
 * phase so it runs regardless of other listeners, but it never stops
 * propagation so downstream handlers are unaffected.
 */
export function installBackspaceNavGuard(win: Window = window): () => void {
  win.addEventListener('keydown', onKeyDown, { capture: true })
  return () => win.removeEventListener('keydown', onKeyDown, { capture: true })
}
