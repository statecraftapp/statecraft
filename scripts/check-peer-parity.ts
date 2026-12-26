/**
 * Drift guard for `src/adapters/host-peers.json` (shared by TS `hostPeers.ts`
 * and Rust `daemon/core/src/importer/bundler.rs` via `include_str!`).
 * Validates Rust inclusion, worker runtime deps, locked peer sets,
 * `EXTERNALS_WITHOUT_DEFAULT_EXPORT` / `peerExports.json` parity against
 * `/vendor/` and `/canvas-shims/`, and importmap override lock rules.
 * Run via `npm run check-peer-parity`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

import peerExports from '../src/adapters/peerExports.json' with { type: 'json' };

import {
  DEFAULT_VUE_VERSION,
  EXTERNALS_WITHOUT_DEFAULT_EXPORT,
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
// Check 1: shared `host-peers.json` contract — Rust inclusion, disjoint
// liveBaselineExternals/droppedLiveExternals partition, full npm externals,
// and locked-key coverage for all daemon externals.

const bundlerRs = fs.readFileSync(
  path.join(repoRoot, 'daemon/core/src/importer/bundler.rs'),
  'utf8',
);

// 1a — bundler.rs compiles in the shared host-peers.json manifest directly.
const expectedInclude = 'include_str!("../../../../src/adapters/host-peers.json")';
if (!bundlerRs.includes(expectedInclude)) {
  failures.push('bundler.rs does not include_str! src/adapters/host-peers.json');
  console.log(`✗ bundler.rs missing \`${expectedInclude}\``);
} else {
  console.log('✓ bundler.rs reads shared src/adapters/host-peers.json');
}

for (const framework of ['react', 'vue'] as const) {
  const identity = liveBaselineExternals(framework);
  const dropped = droppedLiveExternals(framework);
  const allSpecs = HOST_PEERS[framework]
    .filter((e) => e.externalSpec !== null)
    .map((e) => e.externalSpec as string);
  diffSets(
    `liveBaselineExternals("${framework}") ∪ droppedLiveExternals("${framework}") ↔ externalSpec`,
    allSpecs,
    [...identity, ...dropped],
  );
}

// 1b — the npm path keeps the full set.
diffSets(
  'computeBaseExternals() ↔ HOST_PEERS.react.externalSpec',
  computeBaseExternals([]),
  HOST_PEERS.react
    .filter((e) => e.externalSpec !== null)
    .map((e) => e.externalSpec as string),
);

// 1c — everything the daemon externalises resolves to a locked key.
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
// Check 2: LOCKED_PEER_SPECIFIERS matches HOST_PEERS.react.locked.

const lockedFromManifest = HOST_PEERS.react
  .filter((e) => e.locked)
  .map((e) => e.specifier);
diffSets('LOCKED_PEER_SPECIFIERS ↔ HOST_PEERS.react.locked', lockedFromManifest, [...LOCKED_PEER_SPECIFIERS]);

// ---------------------------------------------------------------------------
// Check 3: `services/journey-worker/package.json` installs every `worker-node`
// peer across React and Vue (excluding `pinned-*` handled directly by the
// harness and React subpaths resolved from `react`/`react-dom`).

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

// Strict diff by package root (handles subpaths like `wouter/memory-location`).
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
// Check 4: every Vue `/vendor/` URL in `host-peers.json` matches `DEFAULT_VUE_VERSION`.

{
  const mismatched = HOST_PEERS.vue
    .filter((e) => e.importmapUrl !== null && !e.importmapUrl.includes(`@${DEFAULT_VUE_VERSION}/`))
    .map((e) => `${e.specifier} -> ${e.importmapUrl}`);
  if (mismatched.length > 0) {
    failures.push('host-peers.json Vue importmap URLs do not match defaultVueVersion');
    console.log(`✗ host-peers.json Vue URLs ↔ defaultVueVersion (${DEFAULT_VUE_VERSION})`);
    for (const m of mismatched) console.log(`    ${m}`);
  } else {
    console.log(`✓ host-peers.json Vue URLs match defaultVueVersion (${DEFAULT_VUE_VERSION})`);
  }
}

// ---------------------------------------------------------------------------
// Check 5: every externalised peer resolves in the browser importmap.
// Without an importmap entry, builds and the Node render harness still pass,
// but the browser canvas fails at load with an unresolvable bare specifier.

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
// Check 6: `EXTERNALS_WITHOUT_DEFAULT_EXPORT` matches whether each pinned
// importmap URL actually exports a `default` (independent of npm CJS builds).

const rustNoDefault = EXTERNALS_WITHOUT_DEFAULT_EXPORT;

// 6a (offline): every entry must be externalised (no stale dropped peers).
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

/** Direct default export check (does not follow `export *`, matching browser ESM rules). */
function bodyHasDefaultExport(body: string): boolean {
  return /^\s*export\s+default/m.test(body) || /export\s*\{[^}]*\bdefault\b[^}]*\}/.test(body);
}

// 6b (offline): verify `/canvas-shims/` files in both directions.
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

// 6c: verify `/vendor/` pins on every run, and remote pins when `--network` is passed.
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
// Check 7: `src/adapters/peerExports.json` matches the pinned modules.
// 7a (offline): every externalised baseline peer that resolves in the importmap
// has a recorded row (missing rows are skipped at build time for custom peers).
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

// 7b (offline): `peerExports.json`'s `default` entries agree with `EXTERNALS_WITHOUT_DEFAULT_EXPORT`.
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

// 7c: compare recorded export names against live pins (`/vendor/` always, remote
// with `--network`). Follows `export *` for named exports (unlike 6c, since
// star re-exports never forward `default`).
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
// Check 8: `buildFrameImportmapEntries` enforces locked peer keys so a design
// system's `peers:` cannot load a second React or Vue runtime.

const { exact: tsLockedExact, prefixes: tsLockedPrefixes } = lockedPeerKeys();

// The merge rule itself. `src/` has no test framework, and this is the one
// place that already imports both modules and runs under `npm run check`.
{
  const cases: Array<{
    framework: 'react' | 'vue';
    specifier: string;
    wins: boolean;
    why: string;
  }> = [
    // Non-locked host pins lose to the design system's own.
    { framework: 'react', specifier: 'styled-components', wins: true, why: 'issue #276' },
    { framework: 'react', specifier: '@emotion/react', wins: true, why: 'non-locked' },
    { framework: 'react', specifier: '@tanstack/react-query', wins: true, why: 'not a host pin' },
    // Locked, exact.
    { framework: 'react', specifier: 'react', wins: false, why: 'locked' },
    { framework: 'react', specifier: 'react-dom/client', wins: false, why: 'locked subpath key' },
    { framework: 'react', specifier: 'react-router-dom', wins: false, why: 'locked' },
    // Locked by prefix (`react/` and `react-dom/`).
    { framework: 'react', specifier: 'react/jsx-runtime', wins: false, why: 'locked prefix' },
    { framework: 'react', specifier: 'react-dom/server', wins: false, why: 'locked prefix' },
    // Frame-only transpiler pin passed as an extra lock by the React builder.
    { framework: 'react', specifier: 'react-live', wins: false, why: 'frame-only pin' },
    // Vue: runtime and aliases move together.
    { framework: 'vue', specifier: 'vue', wins: false, why: 'locked' },
    { framework: 'vue', specifier: '@vue/runtime-core', wins: false, why: 'locked alias' },
    { framework: 'vue', specifier: '@vue/runtime-dom', wins: false, why: 'locked alias' },
    // Locked alongside vue so it moves in lockstep with vueVersion.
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
