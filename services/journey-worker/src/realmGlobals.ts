// What the browser provides: one answer, two consumers.
//
// `renderHarness.ts` has to supply browser globals to a design-system bundle
// it evaluates inside jsdom. `dsImport/freeIdentifiers.ts` has to forgive the
// same names when it reports identifiers nothing defines. Until 2026-09-02
// those were two independent lists and they disagreed: the harness forwarded 33
// hand-picked names while the scan forgave all of `globals.node`, so a bundle
// referencing `Buffer` passed the scan, was never supplied by the harness, and
// threw `Buffer is not defined` on the canvas.
//
// The lists are now one set. Anything the harness cannot supply is something the
// scan must not forgive, and that property holds by construction rather than
// by anyone remembering to edit both files.
//
// This inverts a list rather than deleting one. `FORWARDED_REALM_GLOBALS` was
// an allow-list grown one production failure at a time: `Image`,
// `HTMLAnchorElement` and `FileList` were each discovered by a design-system
// import dying on them, and each cost a run. What replaces it is a deny-list
// grown from policy. Every entry below states why that name is withheld, and
// the set does not grow as the browser surface does.

import globalsPkg from 'globals';

/**
 * Every name the browser realm is considered to provide.
 *
 * Deliberately not `globals.node`. The bundle runs in a browser: on the
 * canvas it is an ES module in an iframe, and in the harness it is a function
 * body inside jsdom. Neither has `Buffer`, `global`, `setImmediate` or
 * `clearImmediate`, and the daemon's scratch supplies exactly one Node global,
 * `process`, via `process-shim.js`, which proxies `process.env` and nothing
 * else. So `process` is re-added by hand and the rest are correctly absent.
 */
export const PLATFORM_GLOBAL_NAMES: ReadonlySet<string> = new Set<string>([
  ...Object.keys(globalsPkg.browser ?? {}),
  ...Object.keys(globalsPkg.worker ?? {}),
  // Newest language set, not `es2021`: measured against a real element-admin
  // bundle, `es2021` left `Float16Array` and `Iterator` looking like bugs.
  ...Object.keys(globalsPkg.es2026 ?? globalsPkg.es2021 ?? {}),
  // The one Node global the scratch build actually supplies. See
  // `write_local_scratch_files` in `daemon/core/src/importer/bundler.rs`.
  'process',
  // Reachable as bare names because the global object inherits from
  // Object.prototype. Not in any `globals` set, and minified code does use
  // them bare.
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toString',
  'valueOf',
]);

/**
 * Names the bundle's evaluation wrapper already binds. Forwarding one of these
 * again raises a hard `SyntaxError: Duplicate parameter name not allowed in
 * this context`, because the Babel CJS transform emits `"use strict"` at the
 * top of every module body. `window` and `document` are both own properties of
 * the jsdom window and both in `globals.browser`, so without this exclusion
 * every design system would fail to evaluate.
 */
export const FIXED_PARAM_NAMES: ReadonlySet<string> = new Set([
  'exports',
  'module',
  'require',
  'window',
  'document',
  'globalThis',
]);

/**
 * Browser globals we refuse to hand the bundle even though jsdom implements
 * them and `globals.browser` lists them.
 *
 * This list is everything the automatic derivation gives up, and each entry is
 * a policy decision rather than an oversight.
 *
 * It contains only what `bce27f5` established. `fetch` and `WebSocket` were
 * tried and reverted. A real browser has both, so withholding them does not
 * prevent a bad component; it manufactures a false failure for a good one, as
 * any component that loads data in `setup()` would fail here and render fine on
 * the canvas. `bce27f5` declined to add jsdom's `XMLHttpRequest`; it did not
 * invent an absence for something browsers have.
 *
 * The network is therefore reachable from a render check via `fetch`, as it
 * always has been. Closing that is a separate policy decision with a
 * false-failure cost attached, not a bug in this derivation.
 */
export const REALM_GLOBAL_DENYLIST: ReadonlySet<string> = new Set([
  // A render check must not be able to reach the network. Removed by
  // `bce27f5` after a component that fetched during `setup()` issued a real
  // request and failed asynchronously as a jsdom `AggregateError` carrying a
  // TLS stack, an error naming neither the component nor the design system.
  // Withholding the API instead makes it fail synchronously and get attributed
  // correctly. Node implements neither, so neither needs shadowing: omitting
  // them from the forwarded set is enough.
  'XMLHttpRequest',
  'FileReader',
  // Illegal as a parameter name in strict mode, so these are the two entries
  // that could never be shadowed anyway. They are listed so the constraint is
  // written down where the filter lives. Neither is in `globals.browser`, so
  // neither can arrive through the intersection either.
  'eval',
  'arguments',
]);

/**
 * Node globals the browser does not have, bound to `undefined` so the bundle
 * cannot reach them.
 *
 * This corrects in the opposite direction from the deny-list. The bundle body
 * is a `new Function`, so a bare name nothing binds resolves outward into the
 * worker's own Node scope, which means the harness was supplying `Buffer`,
 * `global` and `setImmediate` to every design system it ever checked while the
 * canvas supplies none of them. Measured with a probe bundle: `typeof Buffer`
 * came back `'function'`.
 *
 * That inversion breaks the property this check depends on:
 * `dsImport/freeIdentifiers.ts` correctly flags `Buffer` as a name nothing
 * defines, but the harness would then render the component green, telling the
 * agent the warning was noise. Shadowing makes the harness match the canvas.
 *
 * The set is derived rather than tabulated: `globals.node` minus everything the
 * browser realm provides. Today that is `__dirname`, `__filename`, `Buffer`,
 * `clearImmediate`, `global` and `setImmediate`. `process` is excluded because
 * the daemon's scratch shims it, and `exports` / `module` / `require` because
 * the wrapper binds them for real.
 */
export const NODE_ONLY_GLOBAL_NAMES: ReadonlySet<string> = new Set(
  Object.keys(globalsPkg.node ?? {}).filter(
    (name) =>
      !PLATFORM_GLOBAL_NAMES.has(name) &&
      name !== 'exports' &&
      name !== 'module' &&
      name !== 'require',
  ),
);

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// ES reserved words plus the strict-mode-only reserved set. The body we bind
// these into is strict, since Babel's CJS output opens with `"use strict"`, so
// the strict list applies.
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null',
  'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var',
  'void', 'while', 'with',
  // Strict mode adds these.
  'implements', 'interface', 'let', 'package', 'private', 'protected',
  'public', 'static', 'yield',
  // Not reserved, but binding them causes more problems than it solves.
  'arguments', 'eval',
]);

/**
 * Can this name be a `new Function` parameter?
 *
 * Two callers, for two different reasons. Here it is defensive: jsdom implements
 * the WebIDL named-properties object, so an element with an `id` becomes an own
 * property of `window`, and `<div id="my-widget">` and `<iframe name="class">`
 * both yield names that would be a `SyntaxError` in a parameter list. The
 * `globals.browser` intersection already excludes them, since neither is a
 * browser global, but one edit to the realm's seed HTML would make that
 * untrue.
 *
 * In `makeThunkFn` it is required: those names come from a design system's own
 * YAML `scope:`, which nothing validates as JavaScript.
 */
export function isBindableIdentifier(name: string): boolean {
  return IDENTIFIER_RE.test(name) && !RESERVED_WORDS.has(name);
}

/**
 * The browser globals to forward into a bundle evaluated in `realm`, paired
 * with their values.
 *
 * Derivation, in order: every own property name of the realm, intersected
 * with the platform set, minus the wrapper's own parameter names, minus the
 * deny-list, minus anything unbindable, minus anything whose read throws, minus
 * anything nullish. It must be `Object.getOwnPropertyNames` rather than
 * `Object.keys`, because jsdom installs `Node`, `Element`, `Event`, `DOMRect`
 * and the rest of the interface constructors as non-enumerable, and 15 of the
 * 33 names the hand-maintained list carried are invisible to `Object.keys`.
 *
 * That last filter must stay `!= null` rather than `!== undefined`.
 * `globals.browser` carries 124 `on*` event-handler names, 87 of which exist on
 * the jsdom window reading `null`. Binding those as parameters would flip
 * `typeof onload` from `'undefined'` to `'object'` and change which branch a
 * feature-detecting library takes. The loose check drops all of them, along with
 * `frameElement` and `event`.
 *
 * Call this before installing `browserShims` onto the realm. `CSS`,
 * `ResizeObserver`, `IntersectionObserver`, `matchMedia` and `visualViewport`
 * are all in `globals.browser`, so once they are written onto the realm they
 * satisfy this intersection too and appear in both lists, giving a duplicate
 * parameter name and a `SyntaxError` on every chunk of every design system.
 *
 * Names and values are collected in one pass so a throwing read cannot leave
 * the two arrays misaligned.
 */
export function resolveForwardedGlobals(realm: Record<string, unknown>): {
  names: string[];
  values: unknown[];
  /**
   * Deny-listed names to bind to `undefined`, so a bare reference cannot fall
   * through the wrapper into the worker's Node scope. See the note on
   * `REALM_GLOBAL_DENYLIST`: omitting a name withholds nothing when Node
   * supplies it too, which is the case for `fetch` and `WebSocket`.
   */
  shadowed: string[];
  /** Names skipped because they are not bindable. Logged, never fatal. */
  unbindable: string[];
} {
  const names: string[] = [];
  const values: unknown[] = [];
  const unbindable: string[] = [];
  // Names bound to `undefined`. Two sources, one reason: a bare name nothing
  // binds falls through to the worker's Node scope, so "not forwarded" is not
  // "not available". `eval` and `arguments` drop out via
  // `isBindableIdentifier` (strict-mode SyntaxErrors in a parameter list). Not
  // gated on presence in the realm, because the hazard is Node's global rather
  // than jsdom's.
  const shadowed = [...REALM_GLOBAL_DENYLIST, ...NODE_ONLY_GLOBAL_NAMES].filter(
    isBindableIdentifier,
  );

  for (const name of Object.getOwnPropertyNames(realm)) {
    if (!PLATFORM_GLOBAL_NAMES.has(name)) continue;
    if (FIXED_PARAM_NAMES.has(name)) continue;
    if (REALM_GLOBAL_DENYLIST.has(name)) continue;
    if (!isBindableIdentifier(name)) {
      unbindable.push(name);
      continue;
    }
    let value: unknown;
    try {
      // `localStorage` and `sessionStorage` are accessors that throw
      // `SecurityError` on an opaque origin. The realm is built with an explicit
      // `https://localhost/` URL so they resolve today; this guard is insurance
      // against that changing rather than a live workaround.
      value = realm[name];
    } catch {
      continue;
    }
    if (value == null) continue;
    names.push(name);
    values.push(value);
  }

  return { names, values, shadowed, unbindable };
}
