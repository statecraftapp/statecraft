// Addresses for the live build's JavaScript files that change when their code
// changes, so a frame can import a new build without reloading.
//
// The live server adds `?h=<hash>` to each relative import in the files it
// serves. The hash covers the file and every file it imports, directly or
// not. After a rebuild, the frame imports `bundle.js` again: changed files
// and the files that import them get new addresses and run again, and
// unchanged files, such as the chunk holding React, keep their address and
// their one running copy.
//
// Imports of the peer entries (`peers/*.js`) keep their plain address. The
// page's import map points at that address, and one copy of each must run.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** A relative import in ES module output: `from './a.js'`, `import './a.js'` or `import('./a.js')`. */
const RELATIVE_IMPORT = /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"\s]+)\2/g;

const isJs = (name: string) => name.endsWith('.js') || name.endsWith('.mjs');

export interface ModuleHashes {
  /** Path relative to `outDir` to the hash of that file and everything it imports. */
  hashes: Map<string, string>;
  /** Paths relative to `outDir` whose imports keep their plain address. */
  plain: Set<string>;
}

/** Every JavaScript file under `dir`, relative to it, with `/` separators. */
function jsFiles(dir: string, ignored: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (isJs(name)) {
        const rel = path.relative(dir, p).split(path.sep).join('/');
        if (!ignored(rel)) out.push(rel);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

/** The output file a relative specifier in `fromRel` points at, if it is one. */
function target(fromRel: string, spec: string, known: Set<string>): string | null {
  const rel = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  return known.has(rel) ? rel : null;
}

/**
 * The hash of each JavaScript file in `outDir` together with everything it
 * imports. `plain` lists the files imported by their plain address.
 */
export function moduleHashes(outDir: string, plain: Set<string>, ignored: (rel: string) => boolean = () => false): ModuleHashes {
  const files = jsFiles(outDir, ignored);
  const known = new Set(files);
  const own = new Map<string, string>();
  const deps = new Map<string, string[]>();
  for (const rel of files) {
    const code = readFileSync(path.join(outDir, rel), 'utf8');
    own.set(rel, createHash('sha256').update(code).digest('hex'));
    const found = new Set<string>();
    for (const m of code.matchAll(RELATIVE_IMPORT)) {
      const t = target(rel, m[3], known);
      if (t) found.add(t);
    }
    deps.set(rel, [...found]);
  }
  const hashes = new Map<string, string>();
  for (const rel of files) {
    // Every file reachable from this one. Chunks can import each other in a
    // loop, so this walks the graph rather than combining child hashes.
    const seen = new Set<string>([rel]);
    const stack = [rel];
    while (stack.length) {
      for (const d of deps.get(stack.pop()!) ?? []) {
        if (!seen.has(d)) {
          seen.add(d);
          stack.push(d);
        }
      }
    }
    const h = createHash('sha256');
    for (const f of [...seen].sort()) h.update(f).update(own.get(f)!);
    hashes.set(rel, h.digest('hex').slice(0, 16));
  }
  return { hashes, plain };
}

/** `code` from `fromRel` with `?h=<hash>` on each relative import of another output file. */
export function addImportHashes(code: string, fromRel: string, mods: ModuleHashes): string {
  const known = new Set(mods.hashes.keys());
  return code.replace(RELATIVE_IMPORT, (whole, lead: string, quote: string, spec: string) => {
    const t = target(fromRel, spec, known);
    if (!t || mods.plain.has(t)) return whole;
    return `${lead}${quote}${spec}?h=${mods.hashes.get(t)}${quote}`;
  });
}

/** One hash for the peer entries and everything they import. */
export function peersHash(mods: ModuleHashes): string {
  const h = createHash('sha256');
  for (const rel of [...mods.plain].sort()) h.update(rel).update(mods.hashes.get(rel) ?? '');
  return h.digest('hex');
}
