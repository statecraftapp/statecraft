/**
 * Drift guard for the agent render harness's browser-globals derivation.
 *
 * `services/journey-worker/src/realmGlobals.ts` replaced a hand-maintained list
 * of 33 names (`FORWARDED_REALM_GLOBALS`, grown one failed design-system import
 * at a time) with `globals.browser ∩ Object.getOwnPropertyNames(realm)` minus a
 * stated deny-list. That derivation is the only thing standing between a
 * bundle and `X is not defined`, and three of its failure modes are silent or
 * catastrophic, so they are asserted here rather than discovered on a run:
 *
 *   1. A `globals` or `jsdom` upgrade drops a name the old list carried.
 *      Silent: the design system that needed it starts failing.
 *   2. A name that cannot be a `new Function` parameter reaches the list.
 *      Catastrophic: a SyntaxError on every chunk of every design system.
 *   3. A future jsdom implements one of our inert shims. Silent both ways:
 *      the stub would become a downgrade masquerading as a fix.
 *
 * Run `npm run check-realm-globals` from the repo root. CI gates on the exit
 * code.
 *
 * Lives in the worker package rather than the repo's `scripts/` because it
 * imports `jsdom` and `globals`, which are the worker's dependencies. A bare
 * import resolves by walking up from this file, and from `scripts/` it would
 * find the root `node_modules` and fail.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';

import { renderDsComponents } from '../src/renderHarness.ts';

import {
  FIXED_PARAM_NAMES,
  NODE_ONLY_GLOBAL_NAMES,
  PLATFORM_GLOBAL_NAMES,
  REALM_GLOBAL_DENYLIST,
  isBindableIdentifier,
  resolveForwardedGlobals,
} from '../src/realmGlobals.ts';

const failures: string[] = [];

function fail(msg: string, detail?: string): void {
  failures.push(msg);
  console.log(`✗ ${msg}`);
  if (detail) console.log(`    ${detail}`);
}

// The 33 names the hand-maintained list carried, verbatim. It is a test
// fixture rather than production config: the derivation must keep producing
// all of them, and losing one breaks a live design system.
const HISTORICAL_FORWARDS = [
  'self', 'top', 'parent', 'frames', 'screen', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'SVGElement', 'DocumentFragment', 'ShadowRoot', 'Text',
  'Comment', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'DOMRect',
  'NodeFilter', 'getComputedStyle', 'devicePixelRatio', 'performance',
  'requestAnimationFrame', 'cancelAnimationFrame', 'innerWidth', 'innerHeight',
  'scrollX', 'scrollY', 'location', 'history', 'localStorage', 'sessionStorage',
];

// Mirrors `browserShims` in `renderHarness.ts`. Kept as names only: this guard
// asserts the relationship (they are the complement of the derived set) rather
// than the stub implementations.
const SHIM_NAMES = [
  'CSS',
  'ResizeObserver',
  'IntersectionObserver',
  'matchMedia',
  'visualViewport',
  'OffscreenCanvas',
];

// Same construction as `loadBundleScopeFromText`. The empty body matters: jsdom
// implements the WebIDL named-properties object, so any element with an `id`
// becomes an own window property.
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'https://localhost/',
  pretendToBeVisual: true,
});
const realm = dom.window as unknown as Record<string, unknown>;

const { names, shadowed, unbindable } = resolveForwardedGlobals(realm);
const produced = new Set(names);

// ---------------------------------------------------------------------------
// Check 1: the regression floor. Every name the hand-maintained list carried
// must still be produced.
const lost = HISTORICAL_FORWARDS.filter((n) => !produced.has(n));
if (lost.length > 0) {
  fail(
    'realm globals: names the previous hand-maintained list carried are no longer forwarded',
    `${lost.join(', ')} — a jsdom or globals upgrade dropped them, and the design systems that needed them will now fail with "X is not defined".`,
  );
} else {
  console.log(`✓ realm globals: all ${HISTORICAL_FORWARDS.length} historical forwards still resolve`);
}

// ---------------------------------------------------------------------------
// Check 2: nothing produced can break the wrapper.
const illegal = names.filter((n) => FIXED_PARAM_NAMES.has(n) || !isBindableIdentifier(n));
if (illegal.length > 0) {
  fail(
    'realm globals: produced a name that cannot be a `new Function` parameter',
    `${illegal.join(', ')} — this is a SyntaxError on every chunk of every design system.`,
  );
} else {
  console.log(`✓ realm globals: all ${names.length} forwarded names are bindable and collision-free`);
}

// ---------------------------------------------------------------------------
// Check 3: the assertion that catches the duplicate-parameter class outright.
// The bundle body is strict (Babel's CJS output opens with `"use strict"`), so
// a duplicate or reserved parameter name is a hard error rather than shadowing.
try {
  const params = ['exports', 'module', 'require', 'window', 'document', 'globalThis', ...SHIM_NAMES, ...names];
  new Function(...params, '"use strict"; return 1;');
  console.log('✓ realm globals: the full strict-mode parameter list compiles');
} catch (err) {
  fail(
    'realm globals: the wrapper parameter list does not compile',
    `${err instanceof Error ? err.message : String(err)} — usually means the forwarded set was computed AFTER the shims were installed onto the realm, so a shim name appears twice.`,
  );
}

// ---------------------------------------------------------------------------
// Check 4: every deny-list entry is still something we would otherwise forward.
// A stale entry gets flagged rather than sitting there forever looking needed.
const wouldForward = new Set(
  Object.getOwnPropertyNames(realm).filter(
    (n) => PLATFORM_GLOBAL_NAMES.has(n) && !FIXED_PARAM_NAMES.has(n) && isBindableIdentifier(n),
  ),
);
const staleDeny = [...REALM_GLOBAL_DENYLIST].filter(
  (n) => !wouldForward.has(n) && n !== 'eval' && n !== 'arguments',
);
if (staleDeny.length > 0) {
  fail(
    'realm globals: deny-list entries that would not be forwarded anyway',
    `${staleDeny.join(', ')} — jsdom no longer implements them, or globals.browser dropped them. Remove the entry or explain why it stays.`,
  );
} else {
  console.log(`✓ realm globals: all ${REALM_GLOBAL_DENYLIST.size} deny-list entries are still load-bearing`);
}

// ---------------------------------------------------------------------------
// Check 5: shims are the complement of the derived set, in both directions.
const shimNotPlatform = SHIM_NAMES.filter((n) => !PLATFORM_GLOBAL_NAMES.has(n));
if (shimNotPlatform.length > 0) {
  fail(
    'realm globals: a shim name is not a real browser global',
    `${shimNotPlatform.join(', ')} — a shim invents an implementation, so the name must at least be one the browser actually has.`,
  );
} else {
  console.log(`✓ realm globals: all ${SHIM_NAMES.length} shim names are real browser globals`);
}

const shimNowImplemented = SHIM_NAMES.filter((n) => realm[n] != null);
if (shimNowImplemented.length > 0) {
  fail(
    'realm globals: jsdom now implements a name we shim with an inert stub',
    `${shimNowImplemented.join(', ')} — our stub is now a DOWNGRADE (an observer that never fires, a \`CSS.supports\` that always says false). Delete the shim and let jsdom's implementation through.`,
  );
} else {
  console.log(`✓ realm globals: jsdom still implements none of the ${SHIM_NAMES.length} shimmed names`);
}

// ---------------------------------------------------------------------------
// Check 6: Node's own globals are shadowed, rather than merely un-forwarded.
//
// The bundle body is a `new Function`, so a bare name nothing binds resolves
// outward into the worker's Node scope. Omitting `Buffer` therefore withholds
// nothing, since Node supplies it, and the harness would render green a
// component that throws on the canvas while `freeIdentifiers.ts` correctly
// flags it. That inverts the harness/scan invariant, so it is asserted here.
const notShadowed = [...NODE_ONLY_GLOBAL_NAMES].filter((n) => !shadowed.includes(n));
if (notShadowed.length > 0) {
  fail(
    'realm globals: Node-only globals are not shadowed',
    `${notShadowed.join(', ')} — these would fall through to the worker's Node scope and be visible to the bundle, which the canvas would not do.`,
  );
} else {
  console.log(`\u2713 realm globals: all ${NODE_ONLY_GLOBAL_NAMES.size} Node-only globals are shadowed`);
}

// A shadowed name must never also be forwarded. That is the same
// duplicate-parameter SyntaxError as the shim collision, from the other side.
const bothWays = shadowed.filter((n) => names.includes(n));
if (bothWays.length > 0) {
  fail('realm globals: a name is both forwarded and shadowed', bothWays.join(', '));
} else {
  console.log(`\u2713 realm globals: the ${shadowed.length} shadowed names are disjoint from the forwarded set`);
}

// A browser has both of these names, so neither may be shadowed. `fetch` was
// added to the deny-list and reverted: withholding it does not stop a bad
// component, it fails a good one that loads data in `setup()` and renders
// fine on the canvas.
for (const n of ['fetch', 'WebSocket']) {
  if (shadowed.includes(n) || REALM_GLOBAL_DENYLIST.has(n)) {
    fail(
      `realm globals: ${n} is withheld, but a real browser has it`,
      'Withholding a browser API manufactures a false failure for a working component. See the note on REALM_GLOBAL_DENYLIST.',
    );
  }
}

// ---------------------------------------------------------------------------
// Check 7: the harness can evaluate a bundle containing `import.meta`.
//
// The bundle body runs via `new Function`, where `import.meta` is a hard
// SyntaxError, and Babel's CJS transform leaves it alone. Any bundle using it
// therefore failed to evaluate at all, taking every component with it and
// reporting a cause that named neither the design system nor the module.
// Vite-built libraries emit it routinely; @nuxt/ui has 8 occurrences.
{
  const dir = mkdtempSync(join(tmpdir(), 'sc-importmeta-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'bundle.js'),
    [
      "const here = import.meta.url;",
      "const mode = import.meta.env.MODE;",
      "if (!here.startsWith('file:')) throw new Error('import.meta.url not a file URL: ' + here);",
      "if (mode !== 'production') throw new Error('import.meta.env.MODE was ' + mode);",
      "export const Probe = { template: '<i>ok</i>' };",
    ].join('\n'),
  );
  const r = await renderDsComponents({
    framework: 'vue',
    bundleJsPath: join(dir, 'bundle.js'),
    components: [{ name: 'Probe', snippet: '<Probe />' }],
  });
  if (!r.ok) {
    fail(
      'render harness: a bundle using `import.meta` does not evaluate',
      r.fatal?.message ?? r.results.find((x) => !x.ok)?.error?.message ?? 'unknown',
    );
  } else {
    console.log('\u2713 render harness: `import.meta` bundles evaluate (url + env bound)');
  }
}

// ---------------------------------------------------------------------------
if (unbindable.length > 0) {
  console.log(`  note: ${unbindable.length} realm name(s) skipped as unbindable: ${unbindable.join(', ')}`);
}

if (failures.length > 0) {
  console.log(`\n${failures.length} realm-globals check(s) failed.`);
  process.exit(1);
}
console.log(`\nrealm globals OK (${names.length} forwarded, ${SHIM_NAMES.length} shimmed, ${shadowed.length} shadowed).`);
