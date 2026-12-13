// Record (and verify) a hash of the render check's inputs.
//
// `check-embedded-bundles.ts` answers "is this committed .mjs still what its
// sources produce?" by rebuilding and byte-comparing. That works for the other
// three bundles and does not work for this one: two builds of unchanged source
// produce different bytes, measured repeatedly. The variants differ only in
// rollup's deconflicting suffixes around the `source-map` package `@babel/
// standalone` carries — `decode$4` against `decode$5`, `SourceMapConsumer`
// hoisted or not — i.e. treeshaking a large CommonJS graph is not reproducible
// here. Cleared caches, pinned the duplicate `@jridgewell/*` copies and
// disabled dependency discovery; the first two changed nothing and the third
// is kept because it is right anyway.
//
// A guard that fails at random is worse than no guard, because everyone learns
// to re-run it until it passes. So this one asks the same question about the
// inputs instead of the output: has any source the bundle is built from changed
// since the bundle was built? That is exactly what the byte-compare was a proxy
// for, and it is cheap, exact, and does not depend on the bundler being
// reproducible.
//
// The cost, stated plainly: it cannot notice a change in a transitive
// dependency inside `node_modules`, which a rebuild would. Package versions are
// lockfile-pinned, so that is a narrow gap, and it is the same gap
// `check-peer-parity` lives with.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const HASH_FILE = 'daemon/core/src/render_check_embedded/render_check.inputs.sha256';

/** Every file whose content the bundle's behaviour depends on. */
const INPUTS = [
  'vite.render-check.config.ts',
  'services/journey-worker/scripts/renderCheck.ts',
  'services/journey-worker/src/embeddedPeers.ts',
  'services/journey-worker/src/renderHarness.ts',
  'services/journey-worker/src/bundleTree.ts',
  'services/journey-worker/src/vueRender.ts',
  'services/journey-worker/src/renderErrors.ts',
  'services/journey-worker/src/realmGlobals.ts',
  'services/journey-worker/src/serverRouterIsolation.ts',
  'services/journey-worker/src/moduleAttribution.ts',
  'services/journey-worker/src/peerShims.ts',
  'services/journey-worker/src/yamlScope.ts',
  // The versions those files resolve against.
  'services/journey-worker/package.json',
];

function computeHash(): string {
  const h = createHash('sha256');
  for (const rel of INPUTS.sort()) {
    h.update(rel);
    h.update('\0');
    h.update(readFileSync(path.join(repoRoot, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

const fresh = computeHash();
const hashPath = path.join(repoRoot, HASH_FILE);

if (process.argv.includes('--write')) {
  writeFileSync(hashPath, `${fresh}\n`);
  console.log(`render-check inputs hashed: ${fresh.slice(0, 12)}…`);
} else {
  let committed = '';
  try {
    committed = readFileSync(hashPath, 'utf8').trim();
  } catch {
    console.error(
      `✗ ${HASH_FILE} is missing. Run \`npm run build:render-check\` and commit the result.`,
    );
    process.exit(1);
  }
  if (committed !== fresh) {
    console.error(`✗ ${HASH_FILE} is STALE`);
    console.error(`    committed ${committed.slice(0, 12)}…, sources hash to ${fresh.slice(0, 12)}…`);
    console.error('    run `npm run build:render-check` and commit the result.');
    process.exit(1);
  }
  console.log(`✓ render_check.mjs matches its sources (${fresh.slice(0, 12)}…)`);
}
