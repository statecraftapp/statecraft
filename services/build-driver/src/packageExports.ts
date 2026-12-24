// Records which of the bundle's exports come from an installed npm package,
// such as `export { Button } from '@usememos/ui'` in the manifest's barrel.
//
// The source of such a component is not in the repository, so the editor does
// not offer to edit it. The bundler resolves each re-export. A package counts
// when the real path of the file it resolves to is inside a `node_modules`
// folder. A workspace package that is linked into `node_modules` resolves to
// a folder in the repository, so it is not counted and stays editable.
//
// The plugin reads each module's export statements from its syntax tree:
// Rollup's `ast`, or the bundler's own parser (`this.parse`) on Rolldown,
// which has no `ast`. Rollup's `exportedBindings` is not used, because it
// lists the outer name of a renamed re-export.
//
// The plugin writes `{ "<export name>": "<package name>" }` to
// `<scratch>/package-exports.json`, outside the published `dist` folder.

import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { warn } from './failure';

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

/** A module id as a file path, without a leading `\0` or a `?query`. */
function idFile(id: string): string {
  return (id.startsWith('\0') ? id.slice(1) : id).split('?')[0] ?? id;
}

/** The real path of a file, or the path itself when it cannot be read. */
function realFile(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * Whether a resolved module id is a file inside a `node_modules` folder, after
 * following links. A workspace package linked into `node_modules` is not.
 */
export function isInstalledFile(id: string): boolean {
  const file = idFile(id);
  if (!path.isAbsolute(file)) return false;
  return realFile(file).split(/[\\/]/).includes('node_modules');
}

/**
 * The name of the installed package a file belongs to: the `name` in the
 * nearest `package.json` that has one, below the `node_modules` folder. When
 * none has a name, the folder name after the last `node_modules`.
 */
export function installedPackageName(file: string, cache = new Map<string, string | undefined>()): string | undefined {
  const real = realFile(idFile(file));
  let dir = path.dirname(real);
  while (path.basename(dir) !== 'node_modules' && path.dirname(dir) !== dir) {
    let name = cache.get(dir);
    if (!cache.has(dir)) {
      try {
        const parsed = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown };
        name = typeof parsed.name === 'string' && parsed.name ? parsed.name : undefined;
      } catch {
        name = undefined;
      }
      cache.set(dir, name);
    }
    if (name) return name;
    dir = path.dirname(dir);
  }
  const parts = real.split(/[\\/]/);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0 || at + 1 >= parts.length) return undefined;
  const first = parts[at + 1]!;
  return first.startsWith('@') && parts[at + 2] ? `${first}/${parts[at + 2]}` : first;
}

/** The first line of `text` that is not empty. */
function firstLine(text: string | undefined): string | undefined {
  return text?.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
}

/**
 * The parser language for a file's extension, or `undefined` for any other
 * file. A `.js` file is read as JSX, which JavaScript is a part of, because
 * projects that set `moduleTypes: { '.js': 'jsx' }` put JSX in it.
 */
export function parserLanguage(id: string): 'js' | 'jsx' | 'ts' | 'tsx' | undefined {
  const ext = path.extname(idFile(id)).toLowerCase();
  if (ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.js' || ext === '.jsx') return 'jsx';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts';
  if (ext === '.tsx') return 'tsx';
  return undefined;
}

interface ModuleInfoLike {
  isEntry?: boolean;
  code?: string | null;
  ast?: unknown;
}

interface PluginContextLike {
  getModuleIds?: () => Iterable<string>;
  getModuleInfo?: (id: string) => ModuleInfoLike | null;
  resolve?: (source: string, importer: string) => Promise<{ id: string; external?: boolean | string } | null>;
  parse?: (code: string, options?: Record<string, unknown>) => unknown;
}

// The parts of an ESTree syntax tree the plugin reads.
interface Node {
  type?: string;
  body?: Node[];
  source?: Node | null;
  specifiers?: Node[];
  local?: Node;
  imported?: Node;
  exported?: Node | null;
  declaration?: Node | null;
  importKind?: string;
  exportKind?: string;
  name?: unknown;
  value?: unknown;
}

/** The name of an identifier, or the value of a string export name. */
function nameOf(node: Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (typeof node.name === 'string') return node.name;
  if (typeof node.value === 'string') return node.value;
  return undefined;
}

/**
 * A name a module exports from another module: `exported` is the name this
 * module exports, `imported` the name it has in `source`. `*` as `imported`
 * is the whole module, as in `export * as NS from`. `exported` is `undefined`
 * for `export * from`, which passes every name through.
 */
export interface ReExport {
  source: string;
  imported: string;
  exported: string | undefined;
}

/** The re-exports in a module's syntax tree. Type-only exports and imports are left out. */
export function reExports(program: Node): ReExport[] {
  const imports = new Map<string, { source: string; imported: string }>();
  const out: ReExport[] = [];
  const body: Node[] = Array.isArray(program?.body) ? program.body : [];
  for (const node of body) {
    if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue;
    const source = nameOf(node.source);
    if (source === undefined) continue;
    for (const spec of node.specifiers ?? []) {
      if (spec.importKind === 'type') continue;
      const local = nameOf(spec.local);
      if (!local) continue;
      if (spec.type === 'ImportDefaultSpecifier') imports.set(local, { source, imported: 'default' });
      else if (spec.type === 'ImportNamespaceSpecifier') imports.set(local, { source, imported: '*' });
      else imports.set(local, { source, imported: nameOf(spec.imported) ?? local });
    }
  }
  for (const node of body) {
    if (node.exportKind === 'type') continue;
    if (node.type === 'ExportAllDeclaration') {
      const source = nameOf(node.source);
      if (source !== undefined) out.push({ source, imported: '*', exported: nameOf(node.exported) });
      continue;
    }
    if (node.type === 'ExportDefaultDeclaration') {
      const local = node.declaration?.type === 'Identifier' ? nameOf(node.declaration) : undefined;
      const from = local ? imports.get(local) : undefined;
      if (from) out.push({ ...from, exported: 'default' });
      continue;
    }
    if (node.type !== 'ExportNamedDeclaration') continue;
    const source = nameOf(node.source);
    for (const spec of node.specifiers ?? []) {
      if (spec.exportKind === 'type') continue;
      const local = nameOf(spec.local);
      const exported = nameOf(spec.exported) ?? local;
      if (!local || !exported) continue;
      if (source !== undefined) {
        out.push({ source, imported: local, exported });
      } else {
        const from = imports.get(local);
        if (from) out.push({ ...from, exported });
      }
    }
  }
  return out;
}

/** Value names explicitly declared or named-exported by a module, which shadow `export *` in ESM. */
function explicitValueExports(program: Node): Set<string> {
  const names = new Set<string>();
  const addPattern = (pat: Node | null | undefined): void => {
    if (!pat) return;
    if (pat.type === 'Identifier') {
      const n = nameOf(pat);
      if (n) names.add(n);
    } else if (pat.type === 'AssignmentPattern') {
      addPattern((pat as unknown as { left?: Node }).left);
    } else if (pat.type === 'RestElement') {
      addPattern((pat as unknown as { argument?: Node }).argument);
    } else if (pat.type === 'ObjectPattern') {
      for (const prop of (pat as unknown as { properties?: Node[] }).properties ?? []) {
        addPattern((prop as unknown as { value?: Node; argument?: Node }).value ?? (prop as unknown as { argument?: Node }).argument);
      }
    } else if (pat.type === 'ArrayPattern') {
      for (const el of (pat as unknown as { elements?: (Node | null)[] }).elements ?? []) addPattern(el);
    }
  };
  const body: Node[] = Array.isArray(program?.body) ? program.body : [];
  for (const node of body) {
    if (node.exportKind === 'type') continue;
    if (node.type === 'ExportAllDeclaration') {
      const ns = nameOf(node.exported);
      if (ns) names.add(ns);
      continue;
    }
    if (node.type === 'ExportDefaultDeclaration') {
      names.add('default');
      continue;
    }
    if (node.type !== 'ExportNamedDeclaration') continue;
    for (const spec of node.specifiers ?? []) {
      if (spec.exportKind === 'type') continue;
      const exported = nameOf(spec.exported) ?? nameOf(spec.local);
      if (exported) names.add(exported);
    }
    const decl = node.declaration as (Node & { id?: Node; declarations?: { id?: Node }[] }) | null | undefined;
    if (!decl) continue;
    if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
      const id = nameOf(decl.id);
      if (id) names.add(id);
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations ?? []) addPattern(d.id);
    }
  }
  return names;
}

export interface PackageExportsResult {
  /** Export name to package name. */
  found: Record<string, string>;
  /** Modules whose exports could not be read, with the reason. */
  unread: { id: string; reason: string }[];
}

/**
 * The exports of the entry modules that re-export from an installed package,
 * by name. Follows re-exports through the repository's own modules, so a
 * barrel that re-exports another barrel still counts.
 */
export async function findPackageExports(ctx: PluginContextLike, entryFile?: string): Promise<PackageExportsResult> {
  const found: Record<string, string> = {};
  const unread: { id: string; reason: string }[] = [];
  if (!ctx.getModuleIds || !ctx.getModuleInfo || !ctx.resolve) return { found, unread };
  // Only the design system's own entry. The build's other entries are
  // Statecraft's prelude and its peer files, such as `peers/react.js`, which
  // re-export every name of React.
  const entryReal = entryFile ? realFile(entryFile) : undefined;
  const entries = [...ctx.getModuleIds()].filter(
    (id) => ctx.getModuleInfo!(id)?.isEntry && (!entryReal || realFile(idFile(id)) === entryReal),
  );
  const names = new Map<string, string | undefined>();
  const programs = new Map<string, Node | null>();

  const programOf = (id: string): Node | null => {
    if (programs.has(id)) return programs.get(id)!;
    const info = ctx.getModuleInfo!(id);
    let program: Node | null = null;
    // Rolldown's `ast` throws, so it is read inside `try`.
    try {
      if (info?.ast && typeof info.ast === 'object') program = info.ast as Node;
    } catch {
      program = null;
    }
    if (!program && typeof info?.code === 'string') {
      if (!ctx.parse) {
        unread.push({ id, reason: 'the bundler has no parser' });
      } else {
        // On Vite 8 the code is already JavaScript. On Rolldown it can still be
        // TypeScript, so the parser is told the file's language when the
        // extension names one.
        const lang = parserLanguage(id);
        try {
          program = ctx.parse(info.code, lang ? { lang } : undefined) as Node;
        } catch (err) {
          unread.push({ id, reason: firstLine((err as Error)?.message) ?? 'the parser failed' });
        }
      }
    }
    programs.set(id, program);
    return program;
  };

  const seen = new Set<string>();
  // `wanted` maps a name this module exports to the name the entry exports it
  // as. `undefined` means every name (the entry itself, or an `export *` chain
  // from it), minus `shadowed` outer names already bound by an enclosing module.
  const walk = async (
    id: string,
    wanted: Map<string, string> | undefined,
    shadowed: ReadonlySet<string>,
    depth: number,
  ): Promise<void> => {
    // Both names are in the key: one module can pass the same name on under
    // 2 outer names, as in `export { Chip as Pill }` and `export { Chip as Tag }`.
    const wantedKey = wanted ? [...wanted].map(([inner, outer]) => `${inner}>${outer}`).join(',') : `*!${[...shadowed].sort().join(',')}`;
    const key = `${id}\n${wantedKey}`;
    if (depth > 8 || seen.has(key)) return;
    seen.add(key);
    const program = programOf(id);
    if (!program) return;
    const explicit = explicitValueExports(program);
    for (const edge of reExports(program)) {
      let outer: string | undefined;
      if (edge.exported !== undefined) {
        if (wanted) {
          if (!wanted.has(edge.exported)) continue;
          outer = wanted.get(edge.exported)!;
        } else {
          if (shadowed.has(edge.exported)) continue;
          outer = edge.exported;
        }
      }
      const resolved = await ctx.resolve!(edge.source, id).catch(() => null);
      if (!resolved || resolved.external) continue;
      const installed = isInstalledFile(resolved.id);
      if (edge.exported === undefined) {
        // `export * from …`: the wanted names pass through, except names
        // explicitly bound in this module, which shadow `export *` in ESM.
        if (!installed) {
          if (wanted) {
            const nextWanted = new Map([...wanted].filter(([inner]) => !explicit.has(inner)));
            if (nextWanted.size > 0) await walk(resolved.id, nextWanted, shadowed, depth + 1);
          } else {
            const nextShadowed = explicit.size > 0 ? new Set([...shadowed, ...explicit]) : shadowed;
            await walk(resolved.id, undefined, nextShadowed, depth + 1);
          }
        }
        continue;
      }
      if (installed) {
        const pkg = installedPackageName(resolved.id, names);
        if (pkg) found[outer!] = pkg;
      } else if (edge.imported !== '*') {
        await walk(resolved.id, new Map([[edge.imported, outer!]]), shadowed, depth + 1);
      }
    }
  };
  for (const entry of entries) await walk(entry, undefined, new Set(), 0);
  return { found, unread };
}

/** A Vite, Rollup or Rolldown plugin that writes `package-exports.json`. It only observes. */
export function packageExportsPlugin(scratch: string, repoRoot?: string, entryFile?: string) {
  const file = path.join(scratch, PACKAGE_EXPORTS_FILE);
  // A file from an earlier build must not describe this one.
  rmSync(file, { force: true });
  return {
    name: 'statecraft:package-exports',
    async buildEnd(this: unknown, error?: Error) {
      if (error) return;
      try {
        const { found, unread } = await findPackageExports(this as PluginContextLike, entryFile);
        if (Object.keys(found).length > 0) writeFileSync(file, JSON.stringify(found));
        if (unread.length > 0) {
          const shown = unread.slice(0, 3).map(({ id, reason }) => {
            const rel = repoRoot ? path.relative(repoRoot, idFile(id)) : idFile(id);
            return `${rel.split(path.sep).join('/')} (${reason})`;
          });
          const more = unread.length > 3 ? ` and ${unread.length - 3} more` : '';
          warn({
            code: 'package_exports_unread',
            message:
              `Statecraft could not read the exports of ${shown.join(', ')}${more}. ` +
              'The editor may offer Edit for a component from an npm package that these files export. Editing it will fail.',
          });
        }
      } catch {
        // The editor then offers Edit for every component, as with no record.
      }
    },
  };
}

/**
 * Write `package-exports.json` from a webpack or Rspack compilation's module
 * graph (`build.bundler: webpack | nextjs | rspack | rsbuild`).
 */
export function writeWebpackPackageExports(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stats: any,
  scratch: string,
): Record<string, string> {
  const file = path.join(scratch, PACKAGE_EXPORTS_FILE);
  rmSync(file, { force: true });
  const found: Record<string, string> = {};
  try {
    const comp = stats?.compilation;
    const graph = comp?.moduleGraph;
    const deps: unknown[] = comp?.entries?.get?.('bundle')?.dependencies ?? [];
    const names = new Map<string, string | undefined>();
    for (const dep of deps) {
      const entryMod = graph?.getModule?.(dep);
      if (!entryMod || typeof graph?.getExportsInfo !== 'function') continue;
      const exportsInfo = graph.getExportsInfo(entryMod);
      for (const exp of exportsInfo?.exports ?? []) {
        const name = exp?.name;
        if (typeof name !== 'string' || !name || name.startsWith('__statecraft_')) continue;
        if (typeof exp.getTarget !== 'function') continue;
        const target = exp.getTarget(graph);
        const res = target?.module?.resource ?? target?.module?.rootModule?.resource;
        if (typeof res === 'string' && isInstalledFile(res)) {
          const pkg = installedPackageName(res, names);
          if (pkg) found[name] = pkg;
        }
      }
    }
    if (Object.keys(found).length > 0) writeFileSync(file, JSON.stringify(found));
  } catch {
    // Same fallback as packageExportsPlugin: omit package-exports.json when unreadable.
  }
  return found;
}
