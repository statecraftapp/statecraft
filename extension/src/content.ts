import { ext } from './browserApi'
import { buildDigest } from './digest'
import { FONT_LIST, TOKENS_CSS } from './config'
import type { CapturedPage, ContentMessage } from './types'

// Injected on demand (chrome.scripting.executeScript) when the user starts a
// capture from the popup. Implements the Paper-style selection UX:
//   • hover to target an element (a highlight box tracks it)
//   • ↑ / ↓ walk the DOM (parent / step back toward the hovered node)
//   • Enter to capture the highlighted element
//   • Esc to cancel
// On capture it builds the computed-DOM digest, hides its own overlay, and
// hands the digest + the element's viewport rect to the background worker
// (which screenshots + crops + creates the trace run).

// Re-injection guard (executed at the bottom of this file so all bindings are
// initialized before start() runs; esbuild lowers top-level consts to `var` in
// IIFE bundles, so early calls would silently read `undefined`).
interface TraceGlobal {
  __statecraftTraceActive?: boolean
  __statecraftTraceReenter?: () => void
}
const w = window as unknown as TraceGlobal

function start() {
  let hovered: Element | null = null
  let current: Element | null = null
  let done = false

  void loadFonts()

  // Overlay chrome lives in a shadow root so the token stylesheet (media queries,
  // color-mix()) is isolated from the host page's CSS.
  const { host: root, shadow } = makeOverlayHost('2147483646')

  const box = el(shadow, 'div', 'box')

  // Floating chip anchored to the hovered element: parent eyebrow (hidden at root)
  // above the current element name and ↑/↓ keycaps.
  const chip = el(shadow, 'div', 'chip')
  const chipUp = el(chip, 'div', 'chip-eyebrow')
  const chipMain = el(chip, 'div', 'chip-main')
  const chipName = el(chipMain, 'span', 'chip-name')
  const chipKeys = el(chipMain, 'span', 'chip-keys')
  const keyUp = el(chipKeys, 'span', 'key key-on-accent')
  const keyDown = el(chipKeys, 'span', 'key key-on-accent')
  keyUp.textContent = '↑'
  keyDown.textContent = '↓'

  // Use word labels ("Enter", "Esc") because the bundled JetBrains Mono latin
  // subset only includes ASCII plus ↑ ↓ · (symbols like ⏎ and ▲ fall back to system fonts).
  const hint = el(shadow, 'div', 'hud')
  hint.append(key('Enter'), text('Capture'), el(null, 'span', 'hud-sep'), key('Esc'), text('Cancel'))

  // --- selection -------------------------------------------------------------
  function isOurs(el: Element | null): boolean {
    return !!el && (el === root || root.contains(el))
  }

  // Shared by the key handler and paint() so keycap disabled state matches actual navigation.
  function upTarget(from: Element | null): Element | null {
    const parent = from?.parentElement
    return parent && parent.tagName !== 'HTML' ? parent : null
  }

  function downTarget(from: Element | null): Element | null {
    if (!from) return null
    // Step back down toward the last hovered node: the child of `from` that
    // contains `hovered`; else the first element child.
    if (hovered && from.contains(hovered) && hovered !== from) {
      for (const child of Array.from(from.children)) {
        if (child === hovered || child.contains(hovered)) return child
      }
    }
    return from.firstElementChild
  }

  // Format as `tag#id` or `tag.class`, matching digest.ts.
  function describe(node: Element): string {
    const tag = node.tagName.toLowerCase()
    const id = node.getAttribute('id')
    if (id) return `${tag}#${id}`
    const cls =
      typeof node.className === 'string' && node.className.trim()
        ? '.' + node.className.trim().split(/\s+/).slice(0, 2).join('.')
        : ''
    return `${tag}${cls}`
  }

  function paint() {
    if (!current) {
      box.style.display = 'none'
      chip.style.display = 'none'
      return
    }
    const r = current.getBoundingClientRect()
    box.style.display = 'block'
    box.style.left = `${r.left}px`
    box.style.top = `${r.top}px`
    box.style.width = `${r.width}px`
    box.style.height = `${r.height}px`

    const up = upTarget(current)
    const down = downTarget(current)

    chip.style.display = 'block'
    chipName.textContent = `${describe(current)} · ${Math.round(r.width)}×${Math.round(r.height)}`
    chipUp.textContent = up ? `↑ ${describe(up)}` : ''
    chipUp.style.display = up ? 'block' : 'none'
    keyUp.classList.toggle('is-off', !up)
    keyDown.classList.toggle('is-off', !down)

    // Measure actual chip dimensions since the eyebrow toggles between 1 and 2 rows.
    const gap = 6
    const chipH = chip.offsetHeight
    const chipW = chip.offsetWidth
    const above = r.top - chipH - gap
    chip.classList.toggle('is-below', above < 0)
    chip.style.top = `${above < 0 ? Math.min(r.top + gap, window.innerHeight - chipH - 4) : above}px`
    chip.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - chipW - 4))}px`
  }

  function onMove(e: MouseEvent) {
    if (done) return
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (!el || isOurs(el)) return
    hovered = el
    current = el
    paint()
  }

  function onScroll() {
    if (!done) paint()
  }

  function onKey(e: KeyboardEvent) {
    if (done) return
    if (e.key === 'Escape') {
      e.preventDefault()
      cancel()
      return
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const next = e.key === 'ArrowUp' ? upTarget(current) : downTarget(current)
      if (next) {
        current = next
        paint()
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      void capture()
    }
  }

  // Suppress the click that would otherwise fire on the page during selection.
  function onClick(e: MouseEvent) {
    if (done) return
    e.preventDefault()
    e.stopPropagation()
  }

  function teardown() {
    document.removeEventListener('mousemove', onMove, true)
    document.removeEventListener('keydown', onKey, true)
    document.removeEventListener('click', onClick, true)
    window.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('resize', onScroll, true)
    root.remove()
    w.__statecraftTraceActive = false
    w.__statecraftTraceReenter = undefined
  }

  function cancel() {
    if (done) return
    done = true
    teardown()
    void ext.runtime.sendMessage({ type: 'CAPTURE_CANCELLED' } satisfies ContentMessage)
  }

  async function capture() {
    if (done || !current) return
    done = true
    const el = current
    const rect = el.getBoundingClientRect()
    const built = buildDigest(el)

    // Hide the overlay and wait two frames before screenshotting.
    root.style.display = 'none'
    await nextFrame()
    await nextFrame()

    // Screenshot in a separate round trip before showing the toast so the fixed
    // bottom toast is not captured in crops covering the lower viewport.
    await ext.runtime.sendMessage({
      type: 'CAPTURE_SHOOT',
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      devicePixelRatio: window.devicePixelRatio || 1,
    } satisfies ContentMessage)

    const page: CapturedPage = {
      digest: built.digest,
      title: built.title,
      url: built.url,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      devicePixelRatio: window.devicePixelRatio || 1,
    }

    const toast = makeToast('Capturing → creating trace run…')
    try {
      const resp = (await ext.runtime.sendMessage({ type: 'CAPTURED', page } satisfies ContentMessage)) as
        | { ok: true; runUrl: string }
        | { ok: false; error: string }
        | undefined
      if (resp && resp.ok) {
        toast.el.textContent = 'Trace started — opening the run…'
      } else {
        toast.el.textContent = `Trace failed: ${resp?.error ?? 'unknown error'}`
        toast.el.classList.add('is-error')
      }
    } catch (err) {
      toast.el.textContent = `Trace failed: ${err instanceof Error ? err.message : String(err)}`
      toast.el.classList.add('is-error')
    } finally {
      setTimeout(toast.remove, 4000)
      teardown()
    }
  }

  // Separate host so the toast outlives teardown() and stays visible after the overlay is removed.
  function makeToast(text: string): { el: HTMLElement; remove: () => void } {
    const { host, shadow } = makeOverlayHost('2147483647')
    const t = el(shadow, 'div', 'hud toast')
    t.textContent = text
    return { el: t, remove: () => host.remove() }
  }

  function nextFrame(): Promise<void> {
    return new Promise((r) => requestAnimationFrame(() => r()))
  }

  document.addEventListener('mousemove', onMove, true)
  document.addEventListener('keydown', onKey, true)
  document.addEventListener('click', onClick, true)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', onScroll, true)

  w.__statecraftTraceReenter = () => {
    if (!done) paint()
  }
}

// -- overlay chrome -----------------------------------------------------------

const OVERLAY_ATTR = 'data-statecraft-trace'

function el(parent: ParentNode | null, tag: string, className: string): HTMLElement {
  const node = document.createElement(tag)
  node.className = className
  parent?.appendChild(node)
  return node as HTMLElement
}

function key(label: string): HTMLElement {
  const node = el(null, 'span', 'key')
  node.textContent = label
  return node
}

function text(label: string): HTMLElement {
  const node = el(null, 'span', 'hud-text')
  node.textContent = label
  return node
}

// Full-viewport click-through shadow host. Host layout uses inline styles because
// host-page CSS rules outrank `:host` rules inside the shadow stylesheet.
function makeOverlayHost(zIndex: string): { host: HTMLElement; shadow: ShadowRoot } {
  const host = document.createElement('div')
  host.setAttribute(OVERLAY_ATTR, 'root')
  Object.assign(host.style, {
    position: 'fixed',
    inset: '0',
    zIndex,
    pointerEvents: 'none',
  } as CSSStyleDeclaration)

  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = overlayCss()
  shadow.appendChild(style)

  document.documentElement.appendChild(host)
  return { host, shadow }
}

// Register bundled fonts on document.fonts instead of @font-face inside the
// shadow root, since Chrome does not reliably apply @font-face declared in shadow trees.
async function loadFonts(): Promise<void> {
  await Promise.all(
    FONT_LIST.map(async ({ file, family, weight }) => {
      try {
        const url = ext.runtime.getURL(`fonts/${file}`)
        const face = new FontFace(family, `url(${url}) format('woff2')`, {
          weight: String(weight),
          style: 'normal',
        })
        document.fonts.add(await face.load())
      } catch {
        // Ignore font load failures (e.g. restrictive page CSP); HUD falls back to system fonts.
      }
    }),
  )
}

// Hoisted function so it is safe to call regardless of esbuild's statement ordering in IIFE output.
function overlayCss(): string {
  return `
/* The app's tokens, with :root rewritten to :host. Inside a shadow tree :root
   still means the document element, so the custom properties would never reach
   our subtree. On :host they inherit down into everything below. */
${TOKENS_CSS.replaceAll(':root', ':host')}

/* Every visible element restates its typography rather than inheriting: the
   host is an ordinary page element, so anything the page sets on it (font,
   letter-spacing, text-transform) would otherwise inherit into the shadow. */
.box {
  position: fixed;
  box-sizing: border-box;
  border: 2px solid var(--accent);
  border-radius: 2px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  pointer-events: none;
  transition: all 40ms linear;
}

/* The chip sits on the element, carrying both its name and the keys that change
   which element that is. The fill is solid accent rather than glass because it
   overlaps arbitrary page content, and the name of what you are about to
   capture has to stay legible over anything. */
.chip {
  position: fixed;
  box-sizing: border-box;
  padding: var(--space-1) var(--space-1-5);
  border-radius: var(--r-chip);
  background: var(--accent);
  color: var(--accent-on);
  box-shadow: var(--shadow-drop-sm);
  white-space: nowrap;
  pointer-events: none;
  -webkit-font-smoothing: antialiased;
}

/* Square off the corner that meets the box, so chip and outline read as one
   object rather than two things that happen to touch. */
.chip { border-bottom-left-radius: 2px; }
.chip.is-below { border-bottom-left-radius: var(--r-chip); border-top-left-radius: 2px; }

/* Names where ↑ goes. The popup's eyebrow idiom, tinted against the accent fill
   rather than --text-2 (which is a ramp for neutral surfaces). */
.chip-eyebrow {
  margin-bottom: 1px;
  color: color-mix(in srgb, var(--accent-on) 66%, transparent);
  font-family: var(--font-mono);
  font-size: var(--fs-3xs);
  font-weight: var(--fw-medium);
  font-style: normal;
  line-height: var(--lh-tight);
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.chip-main {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.chip-name {
  font-family: var(--font-mono);
  font-size: var(--fs-2xs);
  font-weight: var(--fw-medium);
  font-style: normal;
  line-height: 1.4;
  letter-spacing: 0;
  text-transform: none;
}

.chip-keys {
  display: flex;
  gap: var(--space-1);
  margin-left: auto;
}

/* Keycaps, after the editor's own .shortcut-key (src/App.css). That one fills
   with --ink-1, a step on an opaque ramp; here the caps sit on frosted glass or
   on the accent fill, where a solid ink step reads as a flat patch. So the fill
   is mixed from the surrounding text colour instead, and follows it in both
   themes for free. */
.key {
  display: inline-block;
  box-sizing: border-box;
  min-width: 1.5em;
  padding: 1px var(--space-1);
  border: 1px solid color-mix(in srgb, var(--text-0) 14%, transparent);
  border-radius: 4px;
  background: color-mix(in srgb, var(--text-0) 8%, transparent);
  color: var(--text-0);
  font-family: var(--font-mono);
  font-size: var(--fs-2xs);
  font-weight: var(--fw-medium);
  font-style: normal;
  line-height: 1.5;
  letter-spacing: 0;
  text-transform: none;
  text-align: center;
}

.key-on-accent {
  border-color: color-mix(in srgb, var(--accent-on) 28%, transparent);
  background: color-mix(in srgb, var(--accent-on) 18%, transparent);
  color: var(--accent-on);
}

/* Dimmed rather than hidden. A cap that vanishes at the end of the chain reads
   as a layout shift; a dim one shows the direction exists but is unavailable. */
.key.is-off {
  opacity: 0.4;
}

/* Hint bar + toast share the editor's floating-chrome recipe, which is what
   makes them theme-aware. A light HUD over a light page reads because of the
   high-alpha material, the hairline border and the real shadow, for the same
   reason the editor's own panels stay legible over a bright frame. */
.hud {
  position: fixed;
  left: 50%;
  bottom: 20px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: var(--space-2) var(--space-3-5);
  border: 1px solid var(--material-border);
  border-radius: var(--r-card);
  background: var(--material-glass);
  -webkit-backdrop-filter: var(--backdrop-blur);
  backdrop-filter: var(--backdrop-blur);
  box-shadow: var(--shadow-window), inset 0 1px 0 var(--material-highlight);
  color: var(--text-0);
  font-family: var(--font-sans);
  font-size: var(--fs-xs);
  font-weight: var(--fw-medium);
  font-style: normal;
  line-height: 1.4;
  letter-spacing: -0.005em;
  text-transform: none;
  white-space: nowrap;
  pointer-events: none;
  -webkit-font-smoothing: antialiased;
}

/* Separator between the two key/verb pairs. */
.hud-sep {
  width: 1px;
  align-self: stretch;
  margin: 0 var(--space-1);
  background: var(--material-border);
}

.hud-text {
  color: var(--text-2);
}

/* The toast is a plain sentence, so it re-centres what .hud lays out as a row. */
.toast {
  display: block;
  padding: var(--space-2-5) var(--space-4);
  font-size: var(--fs-sm);
  color: var(--text-0);
}

/* Solid rather than glass, so a failure is not read through page content. */
.toast.is-error {
  border-color: transparent;
  background: var(--danger);
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  box-shadow: var(--shadow-window);
  color: var(--accent-on);
}
`
}

// -- entry --------------------------------------------------------------------
// Keep at the bottom of the file so all top-level bindings are initialized before start() runs.

if (w.__statecraftTraceActive) {
  w.__statecraftTraceReenter?.()
} else {
  w.__statecraftTraceActive = true
  start()
}
