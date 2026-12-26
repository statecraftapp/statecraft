// Shared browser global surface for both `renderHarness.ts` (jsdom forwarding)
// and `dsImport/freeIdentifiers.ts` (static scan allow-list), so the harness
// and static scan agree by construction. Uses a policy deny-list over the
// realm's own properties rather than a hand-maintained allow-list.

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
 * Browser globals withheld from the bundle despite jsdom/browser support.
 * `fetch` and `WebSocket` are intentionally NOT denied here: real browsers
 * provide both, so withholding them causes false failures on valid components.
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
 * Node-only globals (`globals.node` minus `PLATFORM_GLOBAL_NAMES` and wrapper
 * params) bound to `undefined` so `new Function` bundle evaluation cannot fall
 * through into the worker's Node scope (e.g. `Buffer`, `global`, `setImmediate`).
 * Keeps harness behavior aligned with the canvas and `freeIdentifiers.ts`.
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
 * Collect browser globals to forward into a bundle evaluated in `realm`.
 *
 * Uses `Object.getOwnPropertyNames` (not `Object.keys`) because jsdom installs
 * interface constructors (`Node`, `Element`, `Event`, etc.) as non-enumerable.
 * Filters with `!= null` (not `!== undefined`) so null `on*` event handlers
 * are omitted rather than flipping `typeof onload` to `'object'`.
 *
 * Must be called BEFORE installing `browserShims` onto `realm`, or shimmed
 * names in `globals.browser` (`CSS`, `ResizeObserver`, `matchMedia`, etc.)
 * would appear twice and cause a strict-mode duplicate-parameter `SyntaxError`.
 * Collects names and values in one pass so throwing accessors cannot misalign them.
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
