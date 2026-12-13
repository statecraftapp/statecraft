// Which source file imports each Node built-in module, such as `node:http`.
//
// A browser cannot load a Node built-in, and the daemon's bundle check fails a
// build that imports one. Live builds make no source map, because a map would
// be published with the bundle. Without one, a bare `import "node:http"` that
// Rolldown or tsdown hoists above every module's code can be traced only to
// `bundle.js`. This plugin records the importer while the bundler resolves the
// import, which costs nothing measurable, and writes it to
// `<scratch>/node-imports.json`, outside the published `dist` folder.

import { rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

export const NODE_IMPORTS_FILE = 'node-imports.json';

/** `http` for `node:http` and `http`. `undefined` for anything else. */
export function builtinName(id: string): string | undefined {
  const bare = id.startsWith('\0') ? id.slice(1) : id;
  if (!isBuiltin(bare)) return undefined;
  return bare.startsWith('node:') ? bare.slice(5) : bare;
}

/** A module id as a path relative to the repo, without a query or a leading `\0`. */
function repoRelative(repoRoot: string, id: string): string {
  const file = (id.startsWith('\0') ? id.slice(1) : id).split('?')[0] ?? id;
  if (!path.isAbsolute(file)) return file;
  return path.relative(repoRoot, file).split(path.sep).join('/');
}

/**
 * The importer to name for one built-in: the first one outside
 * `node_modules`, because that is code the design system's owners can change,
 * else the first one.
 */
export function pickImporter(importers: readonly string[]): string | undefined {
  return importers.find((i) => !i.split(/[\\/]/).includes('node_modules')) ?? importers[0];
}

/**
 * A Vite, Rollup or Rolldown plugin. Put it first, so its `resolveId` sees
 * every import before another plugin resolves it. It only observes.
 */
export function nodeImportsPlugin(scratch: string, repoRoot: string) {
  const file = path.join(scratch, NODE_IMPORTS_FILE);
  // A file from an earlier build must not name the importers of this one.
  rmSync(file, { force: true });
  const seen = new Map<string, string[]>();
  const note = (id: string, importer: string | undefined) => {
    const name = builtinName(id);
    if (!name || !importer) return;
    const list = seen.get(name) ?? [];
    if (!list.includes(importer)) list.push(importer);
    seen.set(name, list);
  };
  return {
    name: 'statecraft:node-imports',
    enforce: 'pre' as const,
    resolveId(source: string, importer: string | undefined) {
      note(source, importer);
      return null;
    },
    buildEnd(this: unknown) {
      // Also read the module graph, for an import resolved before this plugin.
      const ctx = this as {
        getModuleIds?: () => Iterable<string>;
        getModuleInfo?: (id: string) => { importers?: readonly string[]; dynamicImporters?: readonly string[] } | null;
      };
      try {
        for (const id of ctx.getModuleIds?.() ?? []) {
          if (!builtinName(id)) continue;
          const info = ctx.getModuleInfo?.(id);
          for (const importer of [...(info?.importers ?? []), ...(info?.dynamicImporters ?? [])]) note(id, importer);
        }
      } catch {
        // A bundler without these calls still has what `resolveId` saw.
      }
      const out: Record<string, string> = {};
      for (const [name, importers] of seen) {
        const pick = pickImporter(importers);
        if (pick) out[name] = repoRelative(repoRoot, pick);
      }
      try {
        writeFileSync(file, `${JSON.stringify(out)}\n`);
      } catch {
        // The build does not depend on this file.
      }
    },
  };
}
