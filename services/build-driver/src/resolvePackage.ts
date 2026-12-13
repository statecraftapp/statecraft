// Find packages the way Node does from a directory in the user's repo, so the
// driver loads the user's own copy of their bundler.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Walk up from `fromDir` and return the directory of package `name`. */
export function findPackageDir(name: string, fromDir: string): string | null {
  let dir = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return realpathSync(path.dirname(candidate));
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readPackageJson(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
}

const NODE_CONDITIONS = ['node', 'import', 'module', 'default'];

// The conditions a browser build resolves with, such as Vite's dependency
// pre-bundling. A package can point `node` at a CommonJS file and `import` at
// an ES module, and the two files can export different names.
const BROWSER_CONDITIONS = ['browser', 'import', 'module', 'default'];

/** Pick a target out of a package `exports` value for the given conditions. */
function pickTarget(value: unknown, conditions: string[]): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const v of value) {
      const t = pickTarget(v, conditions);
      if (t) return t;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (conditions.includes(key)) {
        const t = pickTarget(v, conditions);
        if (t) return t;
      }
    }
  }
  return null;
}

/** Resolve the ES module entry file of an installed package for Node. */
export function resolveNodeEntry(pkgDir: string, subpath = '.'): string {
  return resolveEntry(pkgDir, subpath, NODE_CONDITIONS);
}

/**
 * Resolve the entry file a browser build uses. Vite's dev server serves this
 * file, so its export names are the ones a frame can import.
 */
export function resolveBrowserEntry(pkgDir: string, subpath = '.'): string {
  return resolveEntry(pkgDir, subpath, BROWSER_CONDITIONS);
}

function resolveEntry(pkgDir: string, subpath: string, conditions: string[]): string {
  const pkg = readPackageJson(pkgDir);
  const exportsField = pkg.exports as unknown;
  if (exportsField !== undefined) {
    const isSubpathMap =
      exportsField !== null &&
      typeof exportsField === 'object' &&
      !Array.isArray(exportsField) &&
      Object.keys(exportsField).some((k) => k.startsWith('.'));
    const entry = isSubpathMap ? (exportsField as Record<string, unknown>)[subpath] : exportsField;
    const target = pickTarget(entry, conditions);
    if (target) return path.join(pkgDir, target);
  }
  if (subpath !== '.') return path.join(pkgDir, subpath);
  const main = (pkg.module as string) || (pkg.main as string) || 'index.js';
  return path.join(pkgDir, main);
}

/** Import a package from the user's repo, not from the driver's location. */
export async function importFromRepo<T = unknown>(
  name: string,
  fromDir: string,
): Promise<{ mod: T; dir: string; version: string } | null> {
  const dir = findPackageDir(name, fromDir);
  if (!dir) return null;
  const file = resolveNodeEntry(dir);
  const mod = (await import(pathToFileURL(file).href)) as T;
  const version = String(readPackageJson(dir).version ?? '0.0.0');
  return { mod, dir, version };
}

export function majorOf(version: string): number {
  const m = /^(\d+)/.exec(version);
  return m ? Number(m[1]) : 0;
}
