/**
 * Drift guard for the host peer set (issue #74).
 *
 * `src/adapters/hostPeers.ts` is the single source of truth, but three
 * downstream consumers can't import from it directly:
 *
 *   - The Rust daemon (`daemon/core/src/importer/bundler.rs`) needs a
 *     hand-maintained `REACT_IDENTITY_EXTERNALS` list.
 *   - The worker (`services/journey-worker/package.json`) installs
 *     `workerResolver: 'worker-node'` specifiers as Node deps so its
 *     render harness can `cjsRequire` them.
 *   - `LOCKED_PEER_SPECIFIERS` is the editor-side guard the YAML schema
 *     enforces; same file but reachable from another file.
 *
 * This script asserts those three derivative views match HOST_PEERS as
 * sets (order-independent). Run `npm run check-peer-parity`. CI gates on
 * the exit code. A failure here means someone added a peer to one place
 * and forgot another; fix it by syncing both sides.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

import peerExports from '../src/adapters/peerExports.json' with { type: 'json' };

import {
  DEFAULT_VUE_VERSION,
  HOST_PEERS,
  buildFrameImportmapEntries,
  buildImportmapEntries,
  droppedLiveExternals,
  isLockedPeerSpecifier,
  liveBaselineExternals,
  lockedPeerKeys,
  type PeerEntry,
} from '../src/adapters/hostPeers.ts';
import { computeBaseExternals } from '../src/adapters/resolverShared.ts';
import { LOCKED_PEER_SPECIFIERS } from '../src/adapters/yamlSchema.ts';
import { buildVendorModules } from '../vite.vendor-modules.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const failures: string[] = [];

function diffSets(label: string, expected: string[], actual: string[]): void {
  const e = new Set(expected);
  const a = new Set(actual);
  const missing = [...e].filter((s) => !a.has(s));
  const extra = [...a].filter((s) => !e.has(s));
  if (missing.length === 0 && extra.length === 0) {
    console.log(`✓ ${label} (${expected.length} entries)`);
    return;
  }
  failures.push(label);
  console.log(`✗ ${label}`);
  if (missing.length > 0) console.log(`    missing: ${missing.join(', ')}`);
  if (extra.length > 0) console.log(`    extra:   ${extra.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Check 1: the Rust externals lists match what `hostPeers.ts` derives.
//
// Since issue #280 `externalSpec` answers two questions with two answers, so
// this is three assertions rather than one:
//
//   1a. The daemon list (`kind: live`) is the IDENTITY subset — the specifiers
//       that resolve to a locked importmap key. Not `entry.locked`:
//       `react/jsx-runtime` is an unlocked row that resolves through the
//       locked `react/` prefix, and inlining it seats a second JSX runtime.
//   1b. The editor's `computeBaseExternals` (`kind: npm`) still covers the
//       FULL set, so shrinking the live list cannot shrink the npm one by
//       accident.
//   1c. Every entry the daemon externalises really does resolve to a locked
//       key. 1a alone would pass if someone de-locked React and edited both
//       sides to match.
//
// Regex-extract the Rust lists directly from the .rs source; codegen was
// rejected because the lists change maybe quarterly.

function extractRustList(label: string, source: string): string[] {
  const re = new RegExp(`const ${label}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`);
  const match = re.exec(source);
  if (!match) {
    throw new Error(`Could not find ${label} in bundler.rs`);
  }
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

const bundlerRs = fs.readFileSync(
  path.join(repoRoot, 'daemon/core/src/importer/bundler.rs'),
  'utf8',
);

// 1a — the daemon's live externals are the identity subset.
diffSets(
  'REACT_IDENTITY_EXTERNALS ↔ liveBaselineExternals("react")',
  extractRustList('REACT_IDENTITY_EXTERNALS', bundlerRs),
  liveBaselineExternals('react'),
);
diffSets(
  'VUE_IDENTITY_EXTERNALS ↔ liveBaselineExternals("vue")',
  extractRustList('VUE_IDENTITY_EXTERNALS', bundlerRs),
  liveBaselineExternals('vue'),
);

// 1a (cont.) — the dropped list the unresolved-import message reads from is
// the exact complement, so a peer added to hostPeers.ts cannot land in neither
// list and silently lose its explanation.
diffSets(
  'REACT_DROPPED_EXTERNALS ↔ droppedLiveExternals("react")',
  extractRustList('REACT_DROPPED_EXTERNALS', bundlerRs),
  droppedLiveExternals('react'),
);

// 1b — the npm path keeps the full set.
diffSets(
  'computeBaseExternals() ↔ HOST_PEERS.react.externalSpec',
  computeBaseExternals([]),
  HOST_PEERS.react
    .filter((e) => e.externalSpec !== null)
    .map((e) => e.externalSpec as string),
);

// 1c — everything the daemon externalises resolves to a locked key. This is
// the assertion that survives someone editing both sides of 1a together.
for (const framework of ['react', 'vue'] as const) {
  const unlocked = liveBaselineExternals(framework).filter(
    (spec) => !isLockedPeerSpecifier(spec),
  );
  if (unlocked.length > 0) {
    failures.push(
      `liveBaselineExternals("${framework}") contains specifiers that do not resolve to a locked importmap key: ${unlocked.join(', ')}`,
    );
    console.log(
      `✗ liveBaselineExternals("${framework}") — not locked: ${unlocked.join(', ')}`,
    );
  } else {
    console.log(
      `✓ liveBaselineExternals("${framework}") — all ${liveBaselineExternals(framework).length} resolve to a locked key`,
    );
  }
}

// ---------------------------------------------------------------------------
// Check 2: LOCKED_PEER_SPECIFIERS matches the `locked: true` subset. Both
// derive from HOST_PEERS today (since PR 2), but this catches anyone who
// reintroduces a hand-authored list.

const lockedFromManifest = HOST_PEERS.react
  .filter((e) => e.locked)
  .map((e) => e.specifier);
diffSets('LOCKED_PEER_SPECIFIERS ↔ HOST_PEERS.react.locked', lockedFromManifest, [...LOCKED_PEER_SPECIFIERS]);

// ---------------------------------------------------------------------------
// Check 3: Worker `package.json` has a runtime dependency for every entry
// with `workerResolver === 'worker-node'`, across both frameworks. The
// render harness renders Vue for real as of issue #245, so the worker's
// node_modules needs the Vue side too.
//
// `pinned-react` / `pinned-vue` entries are excluded by the filter below:
// the harness hands the bundle its own module instance for those rather
// than resolving them, so they're worker deps in their own right (imported
// directly by renderHarness.ts / vueRender.ts) rather than via this list.
//
// React-family subpaths (`react-dom/client`, `react/jsx-runtime`) are
// also skipped: they resolve out of the already-installed `react` /
// `react-dom` packages, not separate npm publishes.

const REACT_FAMILY_SUBPATHS = new Set([
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]);

function requiredWorkerDeps(entries: PeerEntry[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.workerResolver !== 'worker-node') continue;
    if (REACT_FAMILY_SUBPATHS.has(entry.specifier)) continue;
    // The schema entry `scheduler` is locked but never directly imported
    // by a DS bundle; it rides along with react. Skip.
    if (entry.specifier === 'scheduler') continue;
    out.push(entry.specifier);
  }
  return out;
}

const workerPkgJson = JSON.parse(
  fs.readFileSync(
    path.join(repoRoot, 'services/journey-worker/package.json'),
    'utf8',
  ),
);
const workerDeps = Object.keys(workerPkgJson.dependencies ?? {});
const expectedWorkerDeps = requiredWorkerDeps([...HOST_PEERS.react, ...HOST_PEERS.vue]);

// A strict diff, deliberately: the worker has to install everything the
// `workerResolver: 'worker-node'` entries declare so `requireShim`'s
// `cjsRequire(id)` fallback resolves cleanly. A missing dep here is the
// failure mode that issue #74 was opened to fix.
//
// A specifier counts as satisfied if its package-root (everything up to
// the first `/`, or the scope+name for `@scope/pkg/sub`) is installed.
// `wouter/memory-location` is reachable through `wouter`'s exports map
// rather than being a separate publish.
function packageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}
const workerDepRoots = new Set(workerDeps);
const missingWorkerDeps = expectedWorkerDeps.filter(
  (s) => !workerDepRoots.has(packageRoot(s)),
);
if (missingWorkerDeps.length === 0) {
  console.log(`✓ services/journey-worker dependencies cover all 'worker-node' peers (${expectedWorkerDeps.length} required)`);
} else {
  failures.push("services/journey-worker package.json missing 'worker-node' peers");
  console.log("✗ services/journey-worker package.json missing 'worker-node' peers");
  console.log(`    add as runtime deps: ${missingWorkerDeps.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Check 4: the default Vue version matches between TS (`DEFAULT_VUE_VERSION`
// in hostPeers.ts, drives the iframe runtime URL) and Rust
// (`DEFAULT_VUE_VERSION` in bundler.rs, drives the scratch `@vue/compiler-sfc`
// pin). They must agree or the compiler and runtime diverge (issue #177).

const rustVueVersionMatch = /pub const DEFAULT_VUE_VERSION: &str = "([^"]+)";/.exec(
  bundlerRs,
);
if (!rustVueVersionMatch) {
  failures.push('DEFAULT_VUE_VERSION not found in bundler.rs');
  console.log('✗ DEFAULT_VUE_VERSION not found in bundler.rs');
} else if (rustVueVersionMatch[1] !== DEFAULT_VUE_VERSION) {
  failures.push('DEFAULT_VUE_VERSION ↔ bundler.rs version drift');
  console.log('✗ DEFAULT_VUE_VERSION ↔ bundler.rs version drift');
  console.log(`    hostPeers.ts: ${DEFAULT_VUE_VERSION}, bundler.rs: ${rustVueVersionMatch[1]}`);
} else {
  console.log(`✓ DEFAULT_VUE_VERSION ↔ bundler.rs (${DEFAULT_VUE_VERSION})`);
}

// ---------------------------------------------------------------------------
// Check 5: every externalised peer is also resolvable in the browser.
//
// `externalSpec` and `importmapUrl` are the two halves of one contract:
// the first tells the bundler "the host provides this, don't inline it", the
// second is the host providing it. Declaring the first without the second
// produces a bundle whose bare import nothing can resolve, and it fails nowhere
// useful: the build succeeds, and the render harness passes because it resolves
// the specifier from the worker's own node_modules rather than an importmap.
// The only symptom is a blank canvas frame with
// `Module name, '<spec>' does not resolve to a valid URL`. That is how
// `@vue/shared` reached production, surfacing only when vue-vben-admin became
// the first design system to import it.

/**
 * Resolve a bare specifier against an importmap the way a browser does:
 * an exact key wins, otherwise the longest trailing-slash prefix. The second
 * rule matters here: `react/jsx-runtime` carries no entry of its own and is
 * covered by the `react/` prefix, so a check that looked only at each peer's own
 * `importmapUrl` would report a false failure on it.
 */
function resolvesInImportmap(spec: string, imports: Record<string, string>): boolean {
  return resolveInImportmap(spec, imports) !== null;
}

/**
 * Every name a pinned module exports, following `export *` re-exports.
 *
 * Same walk as `scripts/generate-peer-exports.ts`, kept here rather than
 * imported so this script stays a single self-contained checker, the way its
 * regex extraction of the Rust lists already is.
 */
async function liveExportNames(url: string, depth = 0): Promise<Set<string>> {
  const out = new Set<string>();
  if (depth > 4) throw new Error(`${url}: star re-exports deeper than 4 hops`);
  const ast = parse(await pinBody(url), { sourceType: 'module', errorRecovery: true });
  for (const node of ast.program.body) {
    if (node.type === 'ExportDefaultDeclaration') {
      out.add('default');
    } else if (node.type === 'ExportAllDeclaration') {
      for (const n of await liveExportNames(starTarget(node.source.value, url), depth + 1)) {
        out.add(n);
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      for (const sp of node.specifiers) {
        if (sp.type === 'ExportSpecifier') {
          out.add(sp.exported.type === 'Identifier' ? sp.exported.name : sp.exported.value);
        } else if (sp.type === 'ExportDefaultSpecifier') {
          out.add('default');
        } else if (sp.type === 'ExportNamespaceSpecifier') {
          out.add(sp.exported.name);
        }
      }
      const decl = node.declaration;
      if (decl) {
        if (decl.type === 'VariableDeclaration') {
          for (const d of decl.declarations) if (d.id.type === 'Identifier') out.add(d.id.name);
        } else if ('id' in decl && decl.id && decl.id.type === 'Identifier') {
          out.add(decl.id.name);
        }
      }
    }
  }
  return out;
}

/**
 * The source of a pin. A `/vendor/` file is built here from node_modules, the
 * same way the editor build makes it, so checking it needs no network. Any
 * other URL is fetched.
 */
async function pinBody(url: string): Promise<string> {
  if (url.startsWith('/vendor/')) {
    const body = (await buildVendorModules()).get(url);
    if (body === undefined) throw new Error('no such /vendor/ file');
    return body;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Where `export * from '<source>'` in the pin at `base` leads. */
function starTarget(source: string, base: string): string {
  if (base.startsWith('/vendor/') && !source.startsWith('.') && !source.startsWith('/')) {
    const imports = { ...buildImportmapEntries('react'), ...buildImportmapEntries('vue') };
    return resolveInImportmap(source, imports) ?? source;
  }
  return new URL(source, base.startsWith('/') ? `http://vendor.invalid${base}` : base).toString().replace('http://vendor.invalid', '');
}

/** A pin that can be checked without the network. */
function isLocalPin(url: string): boolean {
  return url.startsWith('/vendor/');
}

/** The same resolution, returning the URL — Check 6c needs to fetch it. */
function resolveInImportmap(spec: string, imports: Record<string, string>): string | null {
  if (spec in imports) return imports[spec];
  const prefix = Object.keys(imports)
    .filter((k) => k.endsWith('/') && spec.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return prefix === undefined ? null : imports[prefix] + spec.slice(prefix.length);
}

for (const framework of ['react', 'vue'] as const) {
  const imports = buildImportmapEntries(framework);
  const orphans = HOST_PEERS[framework]
    .filter((e) => e.externalSpec !== null && !resolvesInImportmap(e.externalSpec, imports))
    .map((e) => e.specifier);
  if (orphans.length > 0) {
    failures.push(`HOST_PEERS.${framework}: externalised but not in the importmap`);
    console.log(`✗ HOST_PEERS.${framework}: externalised but unresolvable in the importmap`);
    console.log(`    ${orphans.join(', ')}`);
    console.log('    The bundler will externalise these and the browser cannot resolve them.');
  } else {
    console.log(`✓ HOST_PEERS.${framework}: every externalised peer resolves in the importmap`);
  }
}

// ---------------------------------------------------------------------------
// Check 6: `EXTERNALS_WITHOUT_DEFAULT_EXPORT` (issue #262) names the pins that
// export no `default`, so that a bundle default-importing one gets a
// `external_default_import` build warning. The list is a claim about the URL
// the importmap resolves to rather than about the npm package: most of these
// ship a CommonJS build Node would hand you as a default. What matters is
// whether the pinned file exports one. A claim like that rots silently, so
// verify it.

const rustNoDefault = extractRustList('EXTERNALS_WITHOUT_DEFAULT_EXPORT', bundlerRs);

// 6a (offline): every entry must be externalised. One that is not can never
// appear in a bundle, so it is dead weight, usually a peer that was dropped and
// left behind here.
const allExternalised = new Set(
  (['react', 'vue'] as const).flatMap((f) =>
    HOST_PEERS[f].filter((e) => e.externalSpec !== null).map((e) => e.externalSpec as string),
  ),
);
const notExternalised = rustNoDefault.filter((s) => !allExternalised.has(s));
if (notExternalised.length > 0) {
  failures.push('EXTERNALS_WITHOUT_DEFAULT_EXPORT: entries that are not externalised');
  console.log('✗ EXTERNALS_WITHOUT_DEFAULT_EXPORT: not externalised, so unreachable from a bundle');
  console.log(`    ${notExternalised.join(', ')}`);
} else {
  console.log(
    `✓ EXTERNALS_WITHOUT_DEFAULT_EXPORT: all ${rustNoDefault.length} entries are externalised`,
  );
}

/** A pin has a default only if it says so outright. Deliberately does not follow
 *  `export *`, which is the browser's own rule and the mechanism of #262. */
function bodyHasDefaultExport(body: string): boolean {
  return /^\s*export\s+default/m.test(body) || /export\s*\{[^}]*\bdefault\b[^}]*\}/.test(body);
}

// 6b (offline): the shim-backed claims. These files are in this repo, so there
// is no excuse for taking them on trust. Checked in both directions, so this
// fails the day someone adds a default export to next-navigation.js or removes
// the one on next-link.js.
for (const framework of ['react', 'vue'] as const) {
  const imports = buildImportmapEntries(framework);
  for (const [spec, url] of Object.entries(imports)) {
    if (!url.startsWith('/canvas-shims/')) continue;
    const shimPath = path.join(repoRoot, 'public', url);
    if (!fs.existsSync(shimPath)) {
      failures.push(`canvas shim missing: ${url}`);
      console.log(`✗ ${spec} → ${url} does not exist`);
      continue;
    }
    const hasDefault = bodyHasDefaultExport(fs.readFileSync(shimPath, 'utf8'));
    const listed = rustNoDefault.includes(spec);
    if (hasDefault && listed) {
      failures.push(`EXTERNALS_WITHOUT_DEFAULT_EXPORT lists ${spec}, but its shim has a default`);
      console.log(`✗ ${spec}: listed as having no default, but ${url} exports one`);
    } else if (!hasDefault && !listed) {
      failures.push(`${spec} has no default export and is not listed`);
      console.log(`✗ ${spec}: ${url} exports no default, but it is not in EXTERNALS_WITHOUT_DEFAULT_EXPORT`);
    } else {
      console.log(`✓ ${spec}: shim ${hasDefault ? 'has' : 'has no'} default export, as listed`);
    }
  }
}

// 6c: the claims about every other pin. A `/vendor/` file is built here from
// node_modules, so it is checked on every run. A pin on another site needs the
// network, so it is checked only with --network, and the skip is printed so
// the absence is visible rather than silent.
const wantNetwork =
  process.argv.includes('--network') || process.env.STATECRAFT_PEER_PARITY_NETWORK === '1';
{
  // Iterate the externalised specifiers and resolve each through the importmap
  // the way a browser does, rather than iterating the importmap's own keys.
  const checked = new Set<string>();
  const skipped: string[] = [];
  for (const framework of ['react', 'vue'] as const) {
    const imports = buildImportmapEntries(framework);
    for (const spec of allExternalised) {
      if (checked.has(spec)) continue;
      const url = resolveInImportmap(spec, imports);
      if (url === null || url.startsWith('/canvas-shims/')) continue;
      if (!isLocalPin(url) && !wantNetwork) {
        skipped.push(spec);
        continue;
      }
      checked.add(spec);
      let hasDefault: boolean;
      try {
        hasDefault = bodyHasDefaultExport(await pinBody(url));
      } catch (err) {
        failures.push(`could not fetch pin for ${spec}`);
        console.log(`✗ ${spec}: could not fetch ${url} — ${(err as Error).message}`);
        continue;
      }
      const listed = rustNoDefault.includes(spec);
      if (hasDefault && listed) {
        failures.push(`EXTERNALS_WITHOUT_DEFAULT_EXPORT lists ${spec}, but its pin has a default`);
        console.log(`✗ ${spec}: listed as having no default, but ${url} exports one`);
      } else if (!hasDefault && !listed) {
        failures.push(`${spec} has no default export at its pin and is not listed`);
        console.log(`✗ ${spec}: ${url} exports no default — add it to EXTERNALS_WITHOUT_DEFAULT_EXPORT`);
      } else {
        console.log(`✓ ${spec}: pin ${hasDefault ? 'has' : 'has no'} default export, as listed`);
      }
    }
  }
  if (skipped.length > 0) {
    console.log(`↷ EXTERNALS_WITHOUT_DEFAULT_EXPORT ↔ remote pins (skipped: pass --network): ${skipped.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Check 7: `src/adapters/peerExports.json` still matches the pins.
//
// Issue #275. The bundle-load check refuses a build whose bundle imports a name
// its pinned peer does not export: the `nuxt-ui-dashboard` case, where an
// `#imports` shim opening `export * from 'vue'` silently promised `useState`
// and the browser refused the whole module at load. That verdict is only as
// good as the recorded table, and a table nothing re-measures goes stale the
// first time a pin moves.
//
// 7a is offline and cheap: every externalised specifier that resolves to a URL
// must have a row. A missing row is not a failure of the check at build time
// (an unknown specifier is skipped, deliberately, because a design system's own
// `peers:` carries a URL we do not control), but a baseline pin with no row is
// a silent hole in a check that is supposed to cover them.
{
  const missingRows: string[] = [];
  const seen = new Set<string>();
  for (const framework of ['react', 'vue'] as const) {
    const imports = buildImportmapEntries(framework);
    for (const entry of HOST_PEERS[framework]) {
      const spec = entry.externalSpec;
      if (spec === null || seen.has(spec)) continue;
      if (resolveInImportmap(spec, imports) === null) continue;
      seen.add(spec);
      if (!(spec in peerExports)) missingRows.push(spec);
    }
  }
  if (missingRows.length > 0) {
    failures.push('peerExports.json is missing rows for externalised pins');
    console.log('✗ peerExports.json: no recorded exports for');
    console.log(`    ${missingRows.join(', ')}`);
    console.log('    Run `npm run generate:peer-exports` and commit the result.');
  } else {
    console.log(`✓ peerExports.json: every externalised pin has a row (${seen.size})`);
  }
}

// 7b: the table's `default` claim must agree with
// `EXTERNALS_WITHOUT_DEFAULT_EXPORT`. These are two independently-produced
// answers to the same question, one hand-maintained from issue #262 and one
// fetched, so a disagreement means one of them is stale and neither can be
// trusted until it is resolved. Offline: both are checked-in artifacts.
{
  const disagreements: string[] = [];
  for (const [spec, names] of Object.entries(peerExports as Record<string, string[]>)) {
    const hasDefault = names.includes('default');
    const listedAsNone = rustNoDefault.includes(spec);
    if (hasDefault === listedAsNone) {
      disagreements.push(
        `${spec}: peerExports says ${hasDefault ? 'HAS' : 'has NO'} default, ` +
          `EXTERNALS_WITHOUT_DEFAULT_EXPORT says ${listedAsNone ? 'has NO' : 'HAS'}`,
      );
    }
  }
  if (disagreements.length > 0) {
    failures.push('peerExports.json disagrees with EXTERNALS_WITHOUT_DEFAULT_EXPORT');
    console.log('✗ peerExports.json ↔ EXTERNALS_WITHOUT_DEFAULT_EXPORT disagree');
    for (const d of disagreements) console.log(`    ${d}`);
  } else {
    console.log('✓ peerExports.json agrees with EXTERNALS_WITHOUT_DEFAULT_EXPORT');
  }
}

// 7c: rebuild or re-fetch each pin and compare the whole name list. `/vendor/`
// files are checked on every run, pins on another site only with --network.
//
// This follows `export *` and 6c deliberately does not. A star re-export never
// carries `default`, which is issue #262's mechanism, so the default question
// stops at the first module. Named exports do propagate through a star, so
// the name question keeps going. The two questions need different rules.
{
  const seen = new Set<string>();
  const skipped: string[] = [];
  for (const framework of ['react', 'vue'] as const) {
    const imports = buildImportmapEntries(framework);
    for (const [spec, recorded] of Object.entries(peerExports as Record<string, string[]>)) {
      if (seen.has(spec)) continue;
      const url = resolveInImportmap(spec, imports);
      if (url === null || url.startsWith('/canvas-shims/')) continue;
      if (!isLocalPin(url) && !wantNetwork) {
        skipped.push(spec);
        continue;
      }
      seen.add(spec);
      try {
        const live = await liveExportNames(url);
        const missing = recorded.filter((n) => !live.has(n));
        const extra = [...live].filter((n) => !recorded.includes(n));
        if (missing.length > 0 || extra.length > 0) {
          failures.push(`peerExports.json is stale for ${spec}`);
          console.log(`✗ ${spec}: recorded exports differ from ${url}`);
          if (missing.length > 0) console.log(`    recorded but gone: ${missing.join(', ')}`);
          if (extra.length > 0) console.log(`    live but unrecorded: ${extra.join(', ')}`);
          console.log('    Run `npm run generate:peer-exports` and commit the result.');
        } else {
          console.log(`✓ ${spec}: ${recorded.length} recorded exports match the pin`);
        }
      } catch (err) {
        failures.push(`could not verify peerExports for ${spec}`);
        console.log(`✗ ${spec}: could not fetch ${url} — ${(err as Error).message}`);
      }
    }
  }
  if (skipped.length > 0) {
    console.log(`↷ peerExports.json ↔ remote pins (skipped: pass --network): ${skipped.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Check 8: the Rust locked-peer mirror matches the TS one, and the merge rule
// honours it (issue #276).
//
// `peers:` is refused in three places — the Zod schema, `load_manifest`, and
// `buildFrameImportmapEntries` — and the first two read a list while the third
// reads the flag. A design system that got past a stale list would load a
// second React, which breaks the portal/ref bridge and the fiber walk that
// stamps `data-pid`, with no error naming the cause.

const { exact: tsLockedExact, prefixes: tsLockedPrefixes } = lockedPeerKeys();
diffSets(
  'LOCKED_PEER_SPECIFIERS (Rust) ↔ HOST_PEERS[*].locked',
  extractRustList('LOCKED_PEER_SPECIFIERS', bundlerRs),
  tsLockedExact,
);
diffSets(
  'LOCKED_PEER_PREFIXES (Rust) ↔ locked subpath prefixes',
  extractRustList('LOCKED_PEER_PREFIXES', bundlerRs),
  tsLockedPrefixes,
);

// The merge rule itself. `src/` has no test framework, and this is the one
// place that already imports both modules and runs under `npm run check`.
{
  const cases: Array<{
    framework: 'react' | 'vue';
    specifier: string;
    wins: boolean;
    why: string;
  }> = [
    // The issue: a non-locked host pin loses to the design system's own.
    { framework: 'react', specifier: 'styled-components', wins: true, why: 'issue #276' },
    { framework: 'react', specifier: '@emotion/react', wins: true, why: 'non-locked' },
    { framework: 'react', specifier: '@tanstack/react-query', wins: true, why: 'not a host pin' },
    // Locked, exact.
    { framework: 'react', specifier: 'react', wins: false, why: 'locked' },
    { framework: 'react', specifier: 'react-dom/client', wins: false, why: 'locked subpath key' },
    { framework: 'react', specifier: 'react-router-dom', wins: false, why: 'locked' },
    // Locked by PREFIX. `react/jsx-runtime` is an unlocked PeerEntry — it needs
    // an externalSpec — but resolves through the locked `react/` prefix, so an
    // exact-match guard would let it seat a second React.
    { framework: 'react', specifier: 'react/jsx-runtime', wins: false, why: 'locked prefix' },
    { framework: 'react', specifier: 'react-dom/server', wins: false, why: 'locked prefix' },
    // This frame's own transpiler, passed as an extra lock by the React builder.
    { framework: 'react', specifier: 'react-live', wins: false, why: 'frame-only pin' },
    // Vue: the runtime and its aliases move together or not at all.
    { framework: 'vue', specifier: 'vue', wins: false, why: 'locked' },
    { framework: 'vue', specifier: '@vue/runtime-core', wins: false, why: 'locked alias' },
    { framework: 'vue', specifier: '@vue/runtime-dom', wins: false, why: 'locked alias' },
    // Locked since issue #280. `buildVueImportmapJson` always passed it as
    // `alsoLocked` alongside the other three, so it never won in a real frame
    // either — the row now says what the Vue frame builder already did.
    { framework: 'vue', specifier: '@vue/shared', wins: false, why: 'moves in lockstep with vueVersion' },
  ];

  const PEER_URL = 'https://esm.sh/sentinel@9.9.9';
  const extraLocked: Record<'react' | 'vue', Record<string, string>> = {
    react: { 'react-live': 'https://esm.sh/react-live@4.1.8' },
    vue: {},
  };
  const bad: string[] = [];
  for (const c of cases) {
    const merged = buildFrameImportmapEntries(
      c.framework,
      [{ specifier: c.specifier, url: PEER_URL }],
      extraLocked[c.framework],
    );
    const applied = merged[c.specifier] === PEER_URL;
    if (applied !== c.wins) {
      bad.push(
        `${c.framework}/${c.specifier}: expected the design system's pin to ` +
          `${c.wins ? 'win' : 'lose'} (${c.why}), got ${applied ? 'win' : 'lose'}`,
      );
    }
  }
  // Every key the baseline produces that belongs to a locked entry must be
  // recognised as locked, so adding a locked peer with subpaths cannot quietly
  // leave one of them overridable.
  for (const framework of ['react', 'vue'] as const) {
    for (const entry of HOST_PEERS[framework]) {
      if (!entry.locked) continue;
      for (const key of [entry.specifier, ...Object.keys(entry.subpathEntries ?? {})]) {
        const covered =
          tsLockedExact.includes(key) || tsLockedPrefixes.some((p) => key.startsWith(p));
        if (!covered) bad.push(`${framework}: locked key "${key}" is not covered by lockedPeerKeys()`);
      }
    }
  }
  if (bad.length > 0) {
    failures.push('peer override rule');
    console.log('✗ peer override rule (locked wins, non-locked loses)');
    for (const b of bad) console.log(`    ${b}`);
  } else {
    console.log(`✓ peer override rule honours the locked list (${cases.length} cases)`);
  }
}

// ---------------------------------------------------------------------------
// A bundle that provides its own React replaces the host's pins, locked ones
// included, and removes the prefix keys so no subpath can still load React
// from the host copy. See `applyOwnPeers` in `src/adapters/hostPeers.ts`.
{
  const OWN = 'https://canvas.example/api/ds-assets/ds/hash/peers/';
  const merged = buildFrameImportmapEntries(
    'react',
    [{ specifier: 'react', url: 'https://esm.sh/sentinel@9.9.9' }],
    { 'react-live': 'https://canvas.example/canvas-runtime/react-live.mjs' },
    {
      react: `${OWN}react.js`,
      'react/jsx-runtime': `${OWN}react__jsx-runtime.js`,
      'react-dom': `${OWN}react-dom.js`,
      'react-dom/client': `${OWN}react-dom__client.js`,
    },
  );
  const bad: string[] = [];
  if (merged['react'] !== `${OWN}react.js`) bad.push('`react` is not the bundle\'s own file');
  if (merged['react-dom/client'] !== `${OWN}react-dom__client.js`) {
    bad.push('`react-dom/client` is not the bundle\'s own file');
  }
  for (const prefix of ['react/', 'react-dom/']) {
    if (prefix in merged) bad.push(`prefix key \`${prefix}\` survived, so a subpath could load the host React`);
  }
  const hostReact = Object.entries(merged).filter(([, url]) => /\/vendor\/react(-dom)?@[^/]+\/(index|client|jsx-runtime)\.js$/.test(url));
  for (const [key, url] of hostReact) bad.push(`\`${key}\` still points at the host React: ${url}`);
  if (merged['react-live'] !== 'https://canvas.example/canvas-runtime/react-live.mjs') {
    bad.push('`react-live` lost its frame-only pin');
  }
  if (bad.length > 0) {
    failures.push('own peers');
    console.log('✗ a bundle\'s own React replaces the host pins');
    for (const b of bad) console.log(`    ${b}`);
  } else {
    console.log('✓ a bundle\'s own React replaces the host pins');
  }
}

// ---------------------------------------------------------------------------

if (failures.length > 0) {
  console.error(`\n${failures.length} parity check(s) failed.`);
  process.exit(1);
}
console.log('\nAll peer-parity checks passed.');
