// Builds all five embedded Node bundles consumed by `daemon/core` (`include_str!`)
// and verifies each output exists and is non-empty.
//
// Embedded bundles are generated at build time (gitignored) rather than committed
// to source control, so running this check guarantees `daemon/core` always compiles
// against fresh bundles matching the current TypeScript sources.

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';

interface Embedded {
  /** Label used in output. */
  name: string;
  /** Vite config that produces it. */
  config: string;
  /** Output artifact, repo-relative. */
  output: string;
}

const EMBEDDED: Embedded[] = [
  {
    name: 'build-driver',
    config: 'vite.build-driver.config.ts',
    output: 'daemon/core/src/build_driver_embedded/build_driver.mjs',
  },
  {
    name: 'bundle-load-check',
    config: 'vite.bundle-load-check.config.ts',
    output: 'daemon/core/src/bundle_load_check_embedded/bundle_load_check.mjs',
  },
  {
    name: 'state-validator',
    config: 'vite.state-validator.config.ts',
    output: 'daemon/core/src/state_validator_embedded/state_validator.mjs',
  },
  {
    name: 'validator',
    config: 'vite.validator.config.ts',
    output: 'daemon/core/src/validator_embedded/validator.mjs',
  },
  {
    name: 'render-check',
    config: 'vite.render-check.config.ts',
    output: 'daemon/core/src/render_check_embedded/render_check.mjs',
  },
];

const repoRoot = path.resolve(import.meta.dirname, '..');
const failures: string[] = [];

for (const e of EMBEDDED) {
  try {
    execFileSync('npx', ['vite', 'build', '--config', e.config], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    const st = statSync(path.join(repoRoot, e.output));
    if (st.size === 0) {
      failures.push(e.name);
      console.log(`✗ ${e.output} is empty`);
    } else {
      console.log(`✓ ${e.output} built (${st.size} bytes)`);
    }
  } catch (err) {
    failures.push(e.name);
    console.log(`✗ ${e.name}: build failed — ${(err as Error).message}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} embedded bundle(s) failed to build.`);
  process.exit(1);
}
console.log('\nAll embedded bundles built successfully.');
