/**
 * Drift guard for `services/journey-worker/src/realmGlobals.ts`.
 *
 * Verifies that:
 *   1. Upgrades to `globals` or `jsdom` do not drop previously forwarded names.
 *   2. Every forwarded name is a valid `new Function` parameter.
 *   3. Inert shims in `renderHarness.ts` do not mask globals jsdom now implements.
 *
 * Run `npm run check-realm-globals` from the repo root.
 * Lives in the worker package so Node resolves `jsdom` and `globals` from the
 * worker's dependencies.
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

// Baseline names that must continue to resolve.
const HISTORICAL_FORWARDS = [
  'self', 'top', 'parent', 'frames', 'screen', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'SVGElement', 'DocumentFragment', 'ShadowRoot', 'Text',
  'Comment', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'DOMRect',
  'NodeFilter', 'getComputedStyle', 'devicePixelRatio', 'performance',
  'requestAnimationFrame', 'cancelAnimationFrame', 'innerWidth', 'innerHeight',
  'scrollX', 'scrollY', 'location', 'history', 'localStorage', 'sessionStorage',
];

// Mirrors `browserShims` in `renderHarness.ts` (names only).
const SHIM_NAMES = [
  'CSS',
  'ResizeObserver',
  'IntersectionObserver',
  'matchMedia',
  'visualViewport',
  'OffscreenCanvas',
];

// Match `loadBundleScopeFromText`. Empty body avoids WebIDL named-properties polluting window.
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  url: 'https://localhost/',
  pretendToBeVisual: true,
});
const realm = dom.window as unknown as Record<string, unknown>;

const { names, shadowed, unbindable } = resolveForwardedGlobals(realm);
const produced = new Set(names);

// Check 1: regression floor for previously forwarded globals.
const lost = HISTORICAL_FORWARDS.filter((n) => !produced.has(n));
if (lost.length > 0) {
  fail(
    'realm globals: names the previous hand-maintained list carried are no longer forwarded',
    `${lost.join(', ')} — a jsdom or globals upgrade dropped them, and the design systems that needed them will now fail with "X is not defined".`,
  );
} else {
  console.log(`✓ realm globals: all ${HISTORICAL_FORWARDS.length} historical forwards still resolve`);
}

// Check 2: all forwarded names are valid, collision-free Function parameters.
const illegal = names.filter((n) => FIXED_PARAM_NAMES.has(n) || !isBindableIdentifier(n));
if (illegal.length > 0) {
  fail(
    'realm globals: produced a name that cannot be a `new Function` parameter',
    `${illegal.join(', ')} — this is a SyntaxError on every chunk of every design system.`,
  );
} else {
  console.log(`✓ realm globals: all ${names.length} forwarded names are bindable and collision-free`);
}

// Check 3: full parameter list compiles in strict mode (no duplicate or reserved names).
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

// Check 4: every deny-list entry would otherwise be forwarded (flag stale entries).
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

// Check 5: shims are real browser globals that jsdom does not implement.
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

// Check 6: Node-only globals are explicitly shadowed (not merely omitted),
// because `new Function` falls through to Node's global scope for unbound names.
const notShadowed = [...NODE_ONLY_GLOBAL_NAMES].filter((n) => !shadowed.includes(n));
if (notShadowed.length > 0) {
  fail(
    'realm globals: Node-only globals are not shadowed',
    `${notShadowed.join(', ')} — these would fall through to the worker's Node scope and be visible to the bundle, which the canvas would not do.`,
  );
} else {
  console.log(`\u2713 realm globals: all ${NODE_ONLY_GLOBAL_NAMES.size} Node-only globals are shadowed`);
}

// Shadowed names must be disjoint from forwarded names to avoid duplicate parameters.
const bothWays = shadowed.filter((n) => names.includes(n));
if (bothWays.length > 0) {
  fail('realm globals: a name is both forwarded and shadowed', bothWays.join(', '));
} else {
  console.log(`\u2713 realm globals: the ${shadowed.length} shadowed names are disjoint from the forwarded set`);
}

// Browser APIs that must not be shadowed or deny-listed.
for (const n of ['fetch', 'WebSocket']) {
  if (shadowed.includes(n) || REALM_GLOBAL_DENYLIST.has(n)) {
    fail(
      `realm globals: ${n} is withheld, but a real browser has it`,
      'Withholding a browser API manufactures a false failure for a working component. See the note on REALM_GLOBAL_DENYLIST.',
    );
  }
}

// Check 7: bundles containing `import.meta` evaluate (Babel's CJS transform
// leaves `import.meta` intact, which is a SyntaxError inside `new Function`).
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
