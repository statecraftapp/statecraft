// Statecraft builds without the repo's own externals: an app's page supplies
// those modules (as globals, an AMD loader or a server), and a frame has no
// such page. When an import then fails to resolve, the owner needs to know
// that the repo's config lists it, so they can point it at a stub file with
// `aliases`. The names come from the repo's loaded config, not from a search.

import { DriverError } from './types';

/** Module names a failed build could not resolve, from webpack, Rspack, Vite and Rolldown wording. */
const UNRESOLVED = [
  /Can't resolve '([^']+)'/g,
  /failed to resolve import "([^"]+)"/gi,
  /Could not resolve "([^"]+)"/g,
  /Could not resolve '([^']+)'/g,
];

export function unresolvedImports(text: string): string[] {
  const out = new Set<string>();
  for (const re of UNRESOLVED) for (const m of text.matchAll(re)) out.add(m[1]);
  return [...out];
}

/**
 * Whether the repo's externals setting names `id`. Takes webpack's
 * `externals` (string, RegExp, object, list) or Vite's `build.rollupOptions.external`
 * (also a function of the id). webpack's function form needs a callback and
 * is not called.
 */
export function listsExternal(value: unknown, id: string, viteFunction = false): boolean {
  if (!value) return false;
  if (typeof value === 'string') return value === id;
  if (value instanceof RegExp) return value.test(id);
  if (Array.isArray(value)) return value.some((v) => listsExternal(v, id, viteFunction));
  if (typeof value === 'function') {
    if (!viteFunction) return false;
    try {
      return Boolean((value as (id: string) => unknown)(id));
    } catch {
      return false;
    }
  }
  if (typeof value === 'object') return Object.prototype.hasOwnProperty.call(value, id);
  return false;
}

/** A clearer error when a module that failed to resolve is one the repo lists as external, or `null`. */
export function externalsError(text: string, repoExternals: unknown, viteFunction = false): DriverError | null {
  const listed = unresolvedImports(text).filter((id) => listsExternal(repoExternals, id, viteFunction));
  if (listed.length === 0) return null;
  const names = listed.map((n) => `\`${n}\``).join(', ');
  return new DriverError(
    listed.length === 1 ? `\`${listed[0]}\` is external in your config` : 'Modules are external in your config',
    `${names} could not be resolved. Your bundler config lists ${listed.length === 1 ? 'it' : 'them'} as external, which means the app's own page supplies ${listed.length === 1 ? 'it' : 'them'}. Statecraft builds without your config's externals, because frames have no such page.\n\n${text}`,
    `Point ${names} at a stub file with \`aliases\` in statecraft.yaml, for example \`- { name: ${JSON.stringify(listed[0])}, path: statecraft-stubs/empty.js }\`, where the file exports each name the code imports from ${listed[0]}.`,
  );
}
