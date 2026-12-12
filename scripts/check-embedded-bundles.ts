// Four of the five Node bundles the daemon embeds are generated files that are also
// committed, and nothing checked they still matched their sources.
//
// That matters most for `bundle_load_check.mjs` (issue #275). Its claim is that
// the plain build path and the DS-import agent run the same parser, so the two
// cannot give different answers about a bundle. A stale `.mjs` breaks that
// claim, and breaks it silently: the daemon keeps shipping an older check while
// `freeIdentifiers.ts` moves on, and the only symptom is a build that should
// have refused and did not, which is the defect #275 was filed about in the
// first place.
//
// Rebuilds each into a temp directory and byte-compares. Costs four Vite
// library builds, a couple of seconds each.
//
// The fifth, `render_check.mjs` (issue #285), is deliberately not here. Two
// builds of unchanged source produce different bytes — treeshaking the
// `source-map` package inside `@babel/standalone` is not reproducible — so a
// byte-compare would fail at random, and a guard that fails at random is worse
// than none. It is guarded on its INPUTS instead, by
// `scripts/embedded-render-check-hash.ts`, which answers the same question
// without depending on the bundler. That script's header records what was
// measured and what was tried.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

interface Embedded {
  /** Label used in output. */
  name: string;
  /** Vite config that produces it. */
  config: string;
  /** Committed artifact, repo-relative. */
  committed: string;
  /** Basename Vite writes. */
  fileName: string;
  /** The npm script that regenerates it. */
  script: string;
}

const EMBEDDED: Embedded[] = [
  {
    name: 'bundle-load-check',
    config: 'vite.bundle-load-check.config.ts',
    committed: 'daemon/core/src/bundle_load_check_embedded/bundle_load_check.mjs',
    fileName: 'bundle_load_check.mjs',
    script: 'npm run build:bundle-load-check',
  },
  {
    name: 'state-validator',
    config: 'vite.state-validator.config.ts',
    committed: 'daemon/core/src/state_validator_embedded/state_validator.mjs',
    fileName: 'state_validator.mjs',
    script: 'npm run build:state-validator',
  },
  {
    name: 'build-driver',
    config: 'vite.build-driver.config.ts',
    committed: 'daemon/core/src/build_driver_embedded/build_driver.mjs',
    fileName: 'build_driver.mjs',
    script: 'npm run build:build-driver',
  },
  {
    name: 'validator',
    config: 'vite.validator.config.ts',
    committed: 'daemon/core/src/validator_embedded/validator.mjs',
    fileName: 'validator.mjs',
    script: 'npm run build:validator',
  },
];

const repoRoot = path.resolve(import.meta.dirname, '..');
const failures: string[] = [];

for (const e of EMBEDDED) {
  const out = mkdtempSync(path.join(tmpdir(), `sc-embedded-${e.name}-`));
  try {
    execFileSync(
      'npx',
      ['vite', 'build', '--config', e.config, '--outDir', out, '--emptyOutDir'],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    const fresh = readFileSync(path.join(out, e.fileName));
    const committed = readFileSync(path.join(repoRoot, e.committed));
    if (fresh.equals(committed)) {
      console.log(`✓ ${e.committed} is up to date`);
    } else {
      failures.push(e.name);
      console.log(`✗ ${e.committed} is STALE`);
      console.log(`    committed ${committed.length} bytes, rebuild produces ${fresh.length}`);
      console.log(`    run \`${e.script}\` and commit the result.`);
    }
  } catch (err) {
    failures.push(e.name);
    console.log(`✗ ${e.name}: could not rebuild — ${(err as Error).message}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} embedded bundle(s) out of date.`);
  process.exit(1);
}
console.log('\nAll embedded bundles match their sources.');
