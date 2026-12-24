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

// Re-injection guard: executeScript may run this file again on the same page.
// If we're already active, just (re)enter selection mode instead of stacking
// listeners.
//
// The guard itself runs at the foot of this file. Running it at the top put
// start() ahead of the `const OVERLAY_CSS` at the bottom, and because esbuild
// lowers a top-level const to `var` in the IIFE bundle, that read `undefined`
// instead of throwing a TDZ error: the shadow root got the literal string
// "undefined" as its stylesheet, so every rule below was silently dropped and
// the overlay rendered as three bare divs on the page. See overlayCss(), which
// is a hoisted function for the same reason.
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

  // --- overlay chrome --------------------------------------------------------
  // Everything lives in a shadow root (see makeOverlayHost). It is the only way
  // to carry the app's tokens as a real stylesheet, since media queries and
  // color-mix() need a sheet rather than inline styles, and it seals the HUD off
  // from the host page's CSS, which used to bleed into any property we did not
  // explicitly set (text-transform, letter-spacing, direction).
  const { host: root, shadow } = makeOverlayHost('2147483646')

  const box = el(shadow, 'div', 'box')

  // The chip rides on the hovered element rather than reporting from the edge of
  // the screen, so the element's name and the two keys that change it sit where
  // the eye already is. Two rows: an eyebrow naming what ↑ would select (absent
  // at the top of the chain), and the current element plus the ↑/↓ caps.
  const chip = el(shadow, 'div', 'chip')
  const chipUp = el(chip, 'div', 'chip-eyebrow')
  const chipMain = el(chip, 'div', 'chip-main')
  const chipName = el(chipMain, 'span', 'chip-name')
  const chipKeys = el(chipMain, 'span', 'chip-keys')
  const keyUp = el(chipKeys, 'span', 'key key-on-accent')
  const keyDown = el(chipKeys, 'span', 'key key-on-accent')
  keyUp.textContent = '↑'
  keyDown.textContent = '↓'

  // ↑/↓ moved onto the chip, so the bar is down to the two keys that end the
  // session. Word caps, matching the vocabulary of the editor's own Cmd+/
  // overlay ("Enter", "Esc"). They are also the safe choice: the bundled
  // JetBrains Mono is Google's `latin` subset, which carries ASCII plus ↑ ↓ ·
  // and nothing else, so ⏎ and ▲ would silently fall out to a system font.
  const hint = el(shadow, 'div', 'hud')
  hint.append(key('Enter'), text('Capture'), el(null, 'span', 'hud-sep'), key('Esc'), text('Cancel'))

  // --- selection -------------------------------------------------------------
  function isOurs(el: Element | null): boolean {
    return !!el && (el === root || root.contains(el))
  }

  // The two ends of the ↑/↓ walk. Shared by the key handler and paint(), so the
  // caps can never advertise a move the keys won't actually make.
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

  // `tag.class`, or `#id` when there is one, matching the precedence the digest
  // itself uses (digest.ts), so the chip names an element the same way the model
  // will see it named.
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
    // The eyebrow names where ↑ goes, so walking up is a known move rather than
    // a guess. It disappears at the top of the chain, which is also what the
    // dimmed cap says from the other direction.
    chipUp.textContent = up ? `↑ ${describe(up)}` : ''
    chipUp.style.display = up ? 'block' : 'none'
    keyUp.classList.toggle('is-off', !up)
    keyDown.classList.toggle('is-off', !down)

    // Measure rather than assume: the chip is one or two rows depending on the
    // eyebrow, so a hardcoded offset would clip it against the viewport top.
    const gap = 6
    const chipH = chip.offsetHeight
    const chipW = chip.offsetWidth
    const above = r.top - chipH - gap
    chip.classList.toggle('is-below', above < 0)
    chip.style.top = `${above < 0 ? Math.min(r.top + gap, window.innerHeight - chipH - 4) : above}px`
    // Clamp both edges. With only the left clamped, a chip on a wide element
    // near the right edge ran off-screen.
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

    // Hide our overlay before the background screenshots the tab, so the
    // highlight box never bleeds into the captured image.
    root.style.display = 'none'
    await nextFrame()
    await nextFrame()

    // Then take the shot as its own round trip, before drawing the toast below.
    // The toast is `position: fixed; bottom: 20px` at max z-index, so if it
    // existed when the background screenshotted, it would be baked into the
    // crop for any selection covering the lower half of the viewport, and that
    // image is handed to the model as visual grounding. Hiding the highlight
    // box but then immediately drawing a toast only swaps one overlay for
    // another; the shot has to happen while the page is genuinely clean.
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

    // Re-show a lightweight "working" toast while the run is created.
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

  // The toast gets its own host rather than living in `root`, because it has to
  // outlive teardown(): it reports the outcome after the overlay is gone.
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

  // Allow re-injection to just repaint rather than stack a second overlay.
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

// A keycap, echoing the editor's own `.shortcut-key` (src/App.css) so the two
// surfaces teach the same shortcut the same way.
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

// A full-viewport, click-through pane with its own shadow root and a copy of the
// stylesheet. The pane's own layout stays as inline styles rather than moving
// into the sheet: a page rule targeting the host element outranks a `:host`
// rule, so `position: fixed` and friends are safer set where the page cannot
// reach.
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

// Register the bundled woff2s on the document's font set rather than declaring
// @font-face inside the shadow root. Font faces are document-scoped, and Chrome
// has long-standing gaps honouring @font-face declared in a shadow tree.
// document.fonts reaches the shadow tree either way, and this adds no
// stylesheet to the host page.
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
        // A page CSP that blocks font-src, or a browser that refuses the
        // extension URL. The HUD falls back to the system stack in
        // --font-sans/--font-mono, which is not worth failing a capture over.
      }
    }),
  )
}

// A hoisted function declaration, deliberately, rather than a const. Function
// declarations hoist completely, so this is readable from anywhere in the module
// no matter where esbuild ends up placing it. A `const` here broke the overlay
// outright (see the note on the re-injection guard above): the bundler lowered
// it to a `var`, the early start() read `undefined`, and the shadow root's
// stylesheet became the four-letter string "undefined" instead of failing
// loudly.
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
// This runs last. Everything above is either a hoisted function declaration or
// reached only from one, so nothing here can read a binding that has not been
// initialised, which is the failure this file shipped with.

if (w.__statecraftTraceActive) {
  w.__statecraftTraceReenter?.()
} else {
  w.__statecraftTraceActive = true
  start()
}
