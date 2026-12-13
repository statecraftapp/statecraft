// Records which of the bundle's exports come from an installed npm package,
// such as `export { Button } from '@usememos/ui'` in the manifest's barrel.
//
// The source of such a component is not in the repository, so the editor does
// not offer to edit it. The bundler resolves each re-export, so a workspace
// package, which resolves to a folder in the repository, is not counted. A
// package counts when the file it resolves to is inside a `node_modules`
// folder.
//
// The plugin writes `{ "<export name>": "<package name>" }` to
// `<scratch>/package-exports.json`, outside the published `dist` folder.

import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const PACKAGE_EXPORTS_FILE = 'package-exports.json';

/** The package name of a bare import, such as `@scope/ui` for `@scope/ui/button`. */
export function packageName(source: string): string | undefined {
  if (source.startsWith('.') || source.startsWith('/') || source.startsWith('\0') || /^[a-z]+:/i.test(source)) {
    return undefined;
  }
  const parts = source.split('/');
  const name = source.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  // A scope alone (`@/components`) is a path alias, not a package.
  if (!name || /^@\/?$/.test(name) || (source.startsWith('@') && parts.length < 2) || name.startsWith('@/')) {
    return undefined;
  }
  return name;
}

/** Whether a resolved module id is a file inside a `node_modules` folder. */
export function isInstalledFile(id: string): boolean {
  const file = (id.startsWith('\0') ? id.slice(1) : id).split('?')[0] ?? id;
  return path.isAbsolute(file) && file.split(/[\\/]/).includes('node_modules');
}

interface ModuleInfoLike {
  isEntry?: boolean;
  exportedBindings?: Record<string, string[]> | null;
}

interface PluginContextLike {
  getModuleIds?: () => Iterable<string>;
  getModuleInfo?: (id: string) => ModuleInfoLike | null;
  resolve?: (source: string, importer: string) => Promise<{ id: string; external?: boolean | string } | null>;
}

/**
 * The exports of the entry modules that re-export from an installed package,
 * by name. Follows re-exports through the repository's own modules, so a
 * barrel that re-exports another barrel still counts.
 */
export async function findPackageExports(ctx: PluginContextLike): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!ctx.getModuleIds || !ctx.getModuleInfo || !ctx.resolve) return out;
  const entries = [...ctx.getModuleIds()].filter((id) => ctx.getModuleInfo!(id)?.isEntry);
  const seen = new Set<string>();
  // `names` is the set of names the entry exports through this module, or
  // `undefined` for all of them (an `export *` chain).
  const walk = async (id: string, names: Map<string, string> | undefined, depth: number): Promise<void> => {
    const key = `${id}\n${names ? [...names.keys()].join(',') : '*'}`;
    if (depth > 8 || seen.has(key)) return;
    seen.add(key);
    const bindings = ctx.getModuleInfo!(id)?.exportedBindings;
    if (!bindings) return;
    for (const [source, exported] of Object.entries(bindings)) {
      if (source === '.') continue;
      const resolved = await ctx.resolve!(source, id).catch(() => null);
      if (!resolved || resolved.external) continue;
      const pkg = packageName(source);
      const installed = pkg !== undefined && isInstalledFile(resolved.id);
      for (const name of exported) {
        if (name === '*') {
          // `export * from …`: every name of that module passes through.
          if (!installed) await walk(resolved.id, names, depth + 1);
          continue;
        }
        if (names && !names.has(name)) continue;
        const outer = names ? names.get(name)! : name;
        if (installed) out[outer] = pkg;
        else await walk(resolved.id, new Map([[name, outer]]), depth + 1);
      }
    }
  };
  for (const entry of entries) await walk(entry, undefined, 0);
  return out;
}

/** A Vite, Rollup or Rolldown plugin that writes `package-exports.json`. It only observes. */
export function packageExportsPlugin(scratch: string) {
  const file = path.join(scratch, PACKAGE_EXPORTS_FILE);
  // A file from an earlier build must not describe this one.
  rmSync(file, { force: true });
  return {
    name: 'statecraft:package-exports',
    async buildEnd(this: unknown, error?: Error) {
      if (error) return;
      try {
        const found = await findPackageExports(this as PluginContextLike);
        if (Object.keys(found).length > 0) writeFileSync(file, JSON.stringify(found));
      } catch {
        // The editor then offers Edit for every component, as with no record.
      }
    },
  };
}
