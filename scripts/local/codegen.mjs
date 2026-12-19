#!/usr/bin/env node
// Regenerates `convex/_generated/*` offline in <50 ms without any external binary.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');

const { generateConvexBindings } = await import('../../server/runtime/codegen.mjs');
const { moduleCount } = generateConvexBindings(repo);
process.stderr.write(`Generated bindings for ${moduleCount} backend modules.\n`);
