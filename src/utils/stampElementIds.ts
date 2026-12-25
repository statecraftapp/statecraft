// Reach the source markers — `data-element-id`, `data-pid`, `data-transition` —
// onto every DOM node in a state-frame's preview, even when the engineer's React
// components don't spread arbitrary props onto their root element.
//
// Background. We inject markers into a state's JSX source
// (`astUtils.ts:injectElementIds` for the per-render `data-element-id`,
// `ensurePersistentIds` for the durable `data-pid`, `attachTransitionToElement`
// for `data-transition`) and read them back from the DOM. For React's built-in DOM
// elements (`<div>`, `<button>`, …) they land on the DOM automatically. For
// engineer-authored components — `function Card({ title, children }) { return
// <div>{children}</div> }` — they arrive as props and are dropped. That is the
// common case: 24 of the 25 components in the Bazaar demo design system have a
// closed props interface and forward nothing.
//
// Fix. After every render, walk the DOM, and for any element missing a marker,
// look up its React fiber, climb the fiber tree to the JSX call site that carries
// it, and stamp it onto the DOM. The climb uses React internals
// (`__reactFiber$xxx`) the way React DevTools does: not officially supported, but
// stable across every React 18 minor.
//
// What each marker anchors. `data-element-id` is per-render and drives selection.
// `data-pid` is durable and is what comments, comment pins and element-bound
// transitions attach to. `data-transition` is what Play/prototype mode hit-tests
// to navigate. All three are read from the DOM rather than the source, so a
// component that swallows props broke all three. Until 2026-07-12 this stamper
// rescued only `data-element-id`, which is why selecting a Bazaar `<TextField>`
// always worked while commenting on it did nothing, no pin rendered, no transition
// could be attached, and clicking it in Play mode was dead.
//
// Stamping only propagates a marker down from a fiber ancestor; it never mints
// one. So a DS component's internal nodes inherit the same pid as the JSX element
// they belong to, which is what `closest()` and `querySelector` want: document
// order puts the outermost host first, so a pin anchors to the component's own
// box. Descending into shadow roots is safe for the same reason: we cannot
// invent a selectable node with no source element behind it.
//
// Shadow roots. A DS component may render into a shadow root; Lit-based design
// systems are a supported shape, see `frameHost/customElementsShim.ts`. Neither
// `TreeWalker`, `querySelectorAll` nor `closest` crosses a shadow boundary, so a
// stamped node inside one would be invisible to every reader. The walk below
// descends into open shadow roots, and `queryDeep` / `queryAllDeep` /
// `closestDeep` below are the shadow-aware lookups the readers use. Closed shadow
// roots are unreachable by construction.
//
// The `hasAttribute` guards short-circuit before any fiber introspection for
// components that do forward their props.

const ELEMENT_ID_ATTR = 'data-element-id';
const PID_ATTR = 'data-pid';
const TRANSITION_ATTR = 'data-transition';
const EDIT_HOST_ATTR = 'data-sc-edit-host';

const MARKER_ATTRS = [ELEMENT_ID_ATTR, PID_ATTR, TRANSITION_ATTR] as const;
type MarkerAttr = (typeof MARKER_ATTRS)[number];

/** Elements already inspected by `stampOne`, so nodes legitimately lacking optional
 *  markers like `data-transition` don't re-climb up to 256 React fibers on every
 *  subsequent `MutationObserver` callback. */
const inspectedElements = new WeakSet<Element>();

/** Documents that `stampElementIds` has walked, and the subset known to contain at
 *  least one open shadow root. Lets `queryDeep` / `queryAllDeep` use native
 *  `querySelector` / `querySelectorAll` on the common shadow-free path. */
const stampedDocs = new WeakSet<Document>();
const docsWithShadow = new WeakSet<Document>();

/** Most recently observed `__reactFiber$xxx` property name; checked first before
 *  scanning `Object.keys(el)`. */
let lastFiberKey: string | null = null;

/** An element that may host an open shadow root, without asserting the host realm's
 *  `Element` constructor (the frame lives in an iframe, so `instanceof` lies). */
type MaybeShadowHost = Element & { shadowRoot?: ShadowRoot | null };

const openShadowRoot = (el: Element): ShadowRoot | null =>
  (el as MaybeShadowHost).shadowRoot ?? null;

const getOwnerDoc = (root: ParentNode): Document | null =>
  root.nodeType === 9 ? (root as Document) : root.ownerDocument;

/**
 * Walk every element under `root`, descending into open shadow roots, and ensure it
 * carries each source marker. Idempotent: nodes that already have an attribute
 * (forwarded from the JSX prop, or stamped on a previous run) are skipped without
 * touching the fiber tree.
 *
 * `onShadowRoot` is called once per shadow root encountered. Callers use it to attach
 * a `MutationObserver` to that root, since observers don't cross shadow boundaries
 * either. Without it, content rendered inside a shadow root after the first pass
 * would never get stamped.
 */
export function stampElementIds(root: Element, onShadowRoot?: (sr: ShadowRoot) => void): void {
  const doc = getOwnerDoc(root);
  if (doc) stampedDocs.add(doc);
  stampOne(root);
  const sr = openShadowRoot(root);
  if (sr) {
    if (doc) docsWithShadow.add(doc);
    onShadowRoot?.(sr);
    stampTree(sr, onShadowRoot, doc);
  }
  stampTree(root, onShadowRoot, doc);
}

function stampTree(
  root: ParentNode,
  onShadowRoot: ((sr: ShadowRoot) => void) | undefined,
  doc: Document | null,
): void {
  // Caution: `root` lives inside an iframe, so `instanceof HTMLElement` against the
  // host realm's constructor would return false on every node. `querySelectorAll`
  // returns Elements without any cross-realm identity check.
  for (const el of root.querySelectorAll('*')) {
    stampOne(el);
    const sr = openShadowRoot(el);
    if (sr) {
      if (doc) docsWithShadow.add(doc);
      onShadowRoot?.(sr);
      stampTree(sr, onShadowRoot, doc);
    }
  }
}

function stampOne(el: Element): void {
  // FrameBody's throwaway inline-edit host. It has no React fiber, so the climb
  // would find nothing today. Never let it inherit an ancestor's id either, or
  // `findElementAtPoint` resolves clicks to a phantom node that vanishes on
  // blur.
  if (el.hasAttribute(EDIT_HOST_ATTR)) return;
  if (inspectedElements.has(el)) return;
  inspectedElements.add(el);

  const missing = MARKER_ATTRS.filter((attr) => !el.hasAttribute(attr));
  if (missing.length === 0) return;

  // One climb for all of them, since they're injected onto the same JSX elements.
  // They resolve independently, so a source carrying only some still works.
  const found = findMarkersViaFiber(el, missing);
  for (const attr of missing) {
    const value = found[attr];
    if (value) el.setAttribute(attr, value);
  }
}

/**
 * Climb the React fiber tree from a DOM node and return the nearest value found in
 * any ancestor's props for each wanted marker. A marker is absent from the result
 * when the node isn't React-managed, or when no ancestor JSX site carried it.
 *
 * Uses the same `__reactFiber$xxx` access pattern as React DevTools. The property
 * name carries a random suffix per React build to discourage abuse, so we look it up
 * by prefix when the last-seen key isn't present on the node.
 */
function findMarkersViaFiber(
  el: Element,
  wanted: readonly MarkerAttr[],
): Partial<Record<MarkerAttr, string>> {
  const found: Partial<Record<MarkerAttr, string>> = {};
  const record = el as unknown as Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let fiber: any = lastFiberKey && lastFiberKey in record ? record[lastFiberKey] : undefined;
  if (!fiber) {
    const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    if (!fiberKey) return found;
    lastFiberKey = fiberKey;
    fiber = record[fiberKey];
  }

  let remaining = wanted.length;
  // Hard cap on the climb depth so a malformed tree can't lock the browser in a
  // loop. State-frame trees are nowhere near this deep.
  let hops = 0;
  while (fiber && hops < 256 && remaining > 0) {
    const props = fiber.memoizedProps ?? fiber.pendingProps;
    if (props && typeof props === 'object') {
      const bag = props as Record<string, unknown>;
      for (const attr of wanted) {
        if (found[attr]) continue;
        const value = bag[attr];
        if (typeof value === 'string' && value.length > 0) {
          found[attr] = value;
          remaining -= 1;
        }
      }
    }
    fiber = fiber.return;
    hops += 1;
  }

  return found;
}

/**
 * `querySelector`, but it descends into open shadow roots. Returns the first match in
 * document order, which for a stamped tree is the outermost node carrying the marker:
 * the component's own box rather than one of its internals. Pin and thread
 * positioning need that node.
 */
export function queryDeep(root: ParentNode | null, selector: string): Element | null {
  if (!root) return null;
  const doc = getOwnerDoc(root);
  if (doc && stampedDocs.has(doc) && !docsWithShadow.has(doc)) {
    return root.querySelector(selector);
  }
  for (const el of root.querySelectorAll('*')) {
    if (el.matches(selector)) return el;
    const sr = openShadowRoot(el);
    if (sr) {
      const hit = queryDeep(sr, selector);
      if (hit) return hit;
    }
  }
  return null;
}

/** `querySelectorAll`, but it descends into open shadow roots. Document order. */
export function queryAllDeep(root: ParentNode | null, selector: string): Element[] {
  if (!root) return [];
  const doc = getOwnerDoc(root);
  if (doc && stampedDocs.has(doc) && !docsWithShadow.has(doc)) {
    return Array.from(root.querySelectorAll(selector));
  }
  const out: Element[] = [];
  collectDeep(root, selector, out);
  return out;
}

function collectDeep(root: ParentNode, selector: string, out: Element[]): void {
  for (const el of root.querySelectorAll('*')) {
    if (el.matches(selector)) out.push(el);
    const sr = openShadowRoot(el);
    if (sr) collectDeep(sr, selector, out);
  }
}

/**
 * `closest`, but it hops shadow boundaries: when the climb runs out of ancestors
 * inside a shadow tree, it continues from that tree's host element.
 */
export function closestDeep(start: Element | null, selector: string): Element | null {
  let node: Element | null = start;
  while (node) {
    const hit = node.closest(selector);
    if (hit) return hit;
    const root = node.getRootNode?.();
    const host = root && 'host' in root ? ((root as ShadowRoot).host as Element) : null;
    if (!host) return null;
    node = host;
  }
  return null;
}

/**
 * The true innermost element an event fired on. Shadow-boundary retargeting rewrites
 * `event.target` to the outermost host, which would hide a stamped node living inside
 * a shadow root; `composedPath()[0]` is the real one.
 */
export function deepEventTarget(event: Event): Element | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const first = (path[0] ?? event.target) as Node | null;
  return first && first.nodeType === 1 ? (first as Element) : null;
}
