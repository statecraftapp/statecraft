// Builds all five embedded Node bundles consumed by `daemon/core` (`include_str!`)
// and verifies each output exists and is non-empty.
//
// Embedded bundles are generated at build time (gitignored) rather than committed
// to source control, so running this check guarantees `daemon/core` always compiles
// against fresh bundles matching the current TypeScript sources.

import { statSync } from 'node:fs';
import path from 'node:path';
import {
  EMBEDDED_BUNDLES,
  buildEmbeddedBundle,
  repoRoot,
} from './build-embedded-bundles.ts';

const failures: string[] = [];

for (const bundle of EMBEDDED_BUNDLES) {
  try {
    await buildEmbeddedBundle(bundle.name, { silent: true });
    const st = statSync(path.join(repoRoot, bundle.output));
    if (st.size === 0) {
      failures.push(bundle.name);
      console.log(`✗ ${bundle.output} is empty`);
    } else {
      console.log(`✓ ${bundle.output} built (${st.size} bytes)`);
    }
  } catch (err) {
    failures.push(bundle.name);
    console.log(`✗ ${bundle.name}: build failed — ${(err as Error).message}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} embedded bundle(s) failed to build.`);
  process.exit(1);
}
console.log('\nAll embedded bundles built successfully.');
