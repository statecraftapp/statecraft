// Make external links work inside the desktop shell (issue #221).
//
// The macOS WKWebView the desktop app embeds handles `target="_blank"` (and
// `window.open`) through its new-window delegate, which fires no navigation
// event. `nav_guard.rs` only sees navigations, so it never gets a chance to
// redirect it, and WKWebView's default is to drop the request silently.
// Every `<a target="_blank">` in the editor is therefore dead in the desktop
// app: clicking "Open pull request", "View in Linear →" or "Install the GitHub
// App" does nothing at all, with no error.
//
// A plain `<a href="https://…">` with no `target` is unaffected, because that
// is a navigation and the native nav guard already sends it to the system
// browser. This guard closes the other half.
//
// Gated on `isDesktop()`: in a normal browser `target="_blank"` works, so the
// guard installs its listeners and then never acts. Unlike
// `backspaceNavGuard`, which runs everywhere, this one needs Tauri's injected
// globals to do its job, so it sniffs for the host deliberately.

import { isDesktop } from './desktop'

/** The anchor a click landed on, looking through shadow roots. `composedPath`
 * is retargeted-path-aware, so a link inside a design-system component's shadow
 * DOM still resolves, for the same reason the marker helpers in
 * `utils/stampElementIds.ts` exist. */
function anchorFromEvent(e: MouseEvent): HTMLAnchorElement | null {
  for (const node of e.composedPath()) {
    if (node instanceof HTMLAnchorElement) return node
  }
  return null
}

function absoluteHttpUrl(href: string, base: string): string | null {
  try {
    const url = new URL(href, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/** Hand a URL to the native opener.
 *
 * `desktopBridge` is imported dynamically, not at the top of this module: it is
 * the seam that pulls in `@tauri-apps/api`, and this file is reachable from
 * `main.tsx` on every host including marketing. A static import would drag the
 * Tauri client into the main chunk for every web visitor.
 *
 * Never throws: a rejected invoke (an older tray without the command, or a
 * denied ACL) degrades to today's behaviour, where nothing happens, rather
 * than breaking the click-handler chain. */
function openNatively(url: string): void {
  void import('./desktopBridge')
    .then(({ openExternalUrl }) => openExternalUrl(url))
    .catch((err) => {
      console.warn('[externalLinkGuard] failed to open externally:', url, err)
    })
}

function onClick(e: MouseEvent) {
  if (e.defaultPrevented) return
  const anchor = anchorFromEvent(e)
  if (!anchor) return
  // Only new-window targets are broken; `_self`/absent navigates normally and
  // the native nav guard handles it from there.
  const target = anchor.target
  if (!target || target === '_self') return
  // `anchor.href` is already absolute, so the base is only a formality here.
  const href = anchor.href && absoluteHttpUrl(anchor.href, anchor.baseURI)
  if (!href) return
  // Cancel the (already doomed) new-window request and route it out instead.
  // Deliberately does not stopPropagation: call sites like Home's PR badge rely
  // on their own onClick stopping the bubble to the surrounding card.
  e.preventDefault()
  openNatively(href)
}

/**
 * Install the desktop external-link guard on a window. Returns a disposer.
 * No-op (returns immediately) outside the desktop shell.
 *
 * Covers both routes the WKWebView swallows:
 *  - `<a target="_blank">`, via a capture-phase click listener;
 *  - `window.open(url)`, via a shim that forwards http(s) URLs to the opener
 *    and returns `null`, which is what WKWebView already returns today, so no
 *    caller regresses.
 */
export function installExternalLinkGuard(win: Window = window): () => void {
  if (!isDesktop()) return () => {}

  // The click listener de-dupes on its own (same handler reference), but
  // double-wrapping `win.open` would not, so mark the window once.
  const marked = win as Window & { __statecraftLinkGuard?: true }
  if (marked.__statecraftLinkGuard) return () => {}
  marked.__statecraftLinkGuard = true

  win.document.addEventListener('click', onClick, { capture: true })

  const nativeOpen = win.open.bind(win)
  win.open = ((url?: string | URL, ...rest: unknown[]) => {
    const raw = typeof url === 'string' ? url : url?.toString()
    const href = raw && absoluteHttpUrl(raw, win.location.href)
    if (href) {
      openNatively(href)
      return null
    }
    return (nativeOpen as (...args: unknown[]) => Window | null)(url, ...rest)
  }) as typeof win.open

  return () => {
    win.document.removeEventListener('click', onClick, { capture: true })
    win.open = nativeOpen
    delete marked.__statecraftLinkGuard
  }
}
