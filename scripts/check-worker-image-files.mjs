/**
 * Guard for the worker bundle.
 *
 * The worker reaches out of its own package for shared code —
 * `../../../../backend/lib/ssrfGuard.js`, `../../../scripts/stateValidatorCore.js`,
 * `../../../../src/adapters/tokenCssPrefixes.js` — so the bundle has to mirror
 * the repo layout. `services/journey-worker/bundle-files.json` lists the repo
 * paths `scripts/local/build.mjs` copies, and this asserts:
 *
 *     every listed path exists, and every import that escapes
 *     services/journey-worker/ resolves to something listed
 *
 * Nothing else checks this. `tsc` passes (the files exist in the repo, just not
 * in the bundle), and the failure is a boot-time ERR_MODULE_NOT_FOUND in a
 * worker that then restarts in a loop while runs sit at `queued`.
 *
 * Run `npm run check-worker-image`. Deliberately dependency-free (plain node,
 * no tsx).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_PKG = 'services/journey-worker';
const WORKER_SRC = `${WORKER_PKG}/src`;
const MANIFEST = `${WORKER_PKG}/bundle-files.json`;

const failures = [];

// ---------------------------------------------------------------------------
// 1. What the bundle stages.
// ---------------------------------------------------------------------------

/** Repo paths present in the bundle: files, plus directories as prefixes. */
const stagedFiles = new Set();
const stagedDirs = new Set();

{
  const listed = JSON.parse(fs.readFileSync(path.join(repoRoot, MANIFEST), 'utf8')).paths;
  for (const src of listed) {
    const srcAbs = path.join(repoRoot, src);
    if (!fs.existsSync(srcAbs)) {
      failures.push(`${MANIFEST} lists "${src}", which doesn't exist in the repo`);
      continue;
    }
    if (fs.statSync(srcAbs).isDirectory()) stagedDirs.add(src);
    else stagedFiles.add(src);
  }
}

// ---------------------------------------------------------------------------
// 2. What the worker source actually imports from outside its own package.
// ---------------------------------------------------------------------------

/** @returns {string[]} repo-relative .ts files under the worker's src/ */
function walkTs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...walkTs(rel));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      // `.js` siblings are gitignored build leftovers — never the source of truth.
      out.push(rel);
    }
  }
  return out;
}

// `import x from 'y'` / `import 'y'` / `import('y')` / `export { a } from 'y'`.
const SPECIFIER_RE = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

/**
 * Resolve a specifier to the repo file that must exist at runtime, mirroring
 * tsx's resolution order (`.js` specifiers prefer their `.ts` source). Returns
 * null when nothing but a `.d.ts` exists — those imports are types, erased
 * before the module ever loads, so the image doesn't need the file.
 */
function resolveRuntimeFile(repoRelNoExt) {
  const base = repoRelNoExt.replace(/\.(js|mjs|ts)$/, '');
  for (const candidate of [`${base}.ts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`]) {
    if (fs.existsSync(path.join(repoRoot, candidate))) return candidate;
  }
  return null;
}

const escaping = new Map(); // repo path needed → importing files

for (const file of walkTs(WORKER_SRC)) {
  const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  for (const [, spec] of source.matchAll(SPECIFIER_RE)) {
    if (!spec.startsWith('.')) continue; // bare specifier → node_modules
    const target = path.posix
      .normalize(path.posix.join(path.posix.dirname(file), spec))
      .replace(/^\.\//, '');
    if (target.startsWith(`${WORKER_PKG}/`)) continue; // inside the package, already copied

    const needed = resolveRuntimeFile(target);
    if (!needed) continue; // type-only (`.d.ts`), or unresolvable — tsc's problem, not ours
    if (!escaping.has(needed)) escaping.set(needed, []);
    escaping.get(needed).push(file);
  }
}

// ---------------------------------------------------------------------------
// 3. Cross-check.
// ---------------------------------------------------------------------------

function isStaged(repoPath) {
  if (stagedFiles.has(repoPath)) return true;
  for (const dir of stagedDirs) {
    if (repoPath === dir || repoPath.startsWith(`${dir}/`)) return true;
  }
  return false;
}

const missing = [...escaping.keys()].filter((p) => !isStaged(p)).sort();

for (const repoPath of missing) {
  const importers = [...new Set(escaping.get(repoPath))].sort();
  failures.push(
    `${repoPath} is imported by ${importers.join(', ')} but the bundle does not stage it ` +
      `into the image — the worker will die at boot with ERR_MODULE_NOT_FOUND.\n` +
      `      Add "${repoPath}" to ${MANIFEST} (or widen a directory already listed)`,
  );
}

if (failures.length > 0) {
  console.log('✗ worker image staging');
  for (const f of failures) console.log(`    ${f}`);
  console.log(
    `\n${failures.length} problem(s). The image would build and deploy green, ` +
      `then crash-loop every machine in the pool.`,
  );
  process.exit(1);
}

console.log(
  `✓ worker bundle staging (${escaping.size} cross-package imports, ` +
    `${stagedFiles.size} file + ${stagedDirs.size} directory paths listed)`,
);
