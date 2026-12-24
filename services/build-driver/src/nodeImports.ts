// Which source file imports each Node built-in module, such as `node:http`.
//
// A browser cannot load a Node built-in, and the daemon's bundle check fails a
// build that imports one. Live builds make no source map, because a map would
// be published with the bundle. Without one, a bare `import "node:http"` that
// Rolldown or tsdown hoists above every module's code can be traced only to
// `bundle.js`. This plugin records the importer while the bundler resolves the
// import, which costs nothing measurable, and writes it to
// `<scratch>/node-imports.json`, outside the published `dist` folder.
//
// The importer is often a built file of another package in the workspace,
// such as `../data-provider/dist/index.mjs`. When that file has a source map,
// the plugin names the source file and line the map points to. When it has
// none, it names the package the file belongs to.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
 * What `node-imports.json` records for one built-in: the importer, or an
 * object when there is more to say. `from` is the built file a source map
 * mapped `source` from. `package` is the package of a built file that has no
 * usable source map. The bundle check may name the built file itself, from
 * the bundle's `//#region` comments, so the daemon uses `from` to replace it.
 */
export type NodeImportSource = string | { source: string; package?: string; from?: string };

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decode one line of a source map's `mappings` into its segments. */
function decodeLine(line: string): number[][] {
  const segments: number[][] = [];
  for (const text of line.split(',')) {
    if (!text) continue;
    const values: number[] = [];
    let value = 0;
    let shift = 0;
    for (const ch of text) {
      const digit = BASE64.indexOf(ch);
      if (digit < 0) return segments;
      value += (digit & 31) << shift;
      if (digit & 32) {
        shift += 5;
        continue;
      }
      values.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
    segments.push(values);
  }
  return segments;
}

/**
 * The source file and 1-based line that a source map gives for a position in
 * the generated file. `line` and `column` are 0-based. `undefined` when the
 * map has nothing for that line.
 */
export function mapToSource(
  map: { sources?: (string | null)[]; sourceRoot?: string; mappings?: string },
  line: number,
  column: number,
): { source: string; line: number } | undefined {
  if (typeof map.mappings !== 'string' || !Array.isArray(map.sources)) return undefined;
  const lines = map.mappings.split(';');
  // Source index and original line are relative to the previous segment,
  // across lines. The generated column restarts on each line.
  let src = 0;
  let origLine = 0;
  let best: { src: number; line: number } | undefined;
  for (let i = 0; i <= line && i < lines.length; i++) {
    let genCol = 0;
    for (const seg of decodeLine(lines[i])) {
      genCol += seg[0];
      if (seg.length < 4) continue;
      src += seg[1];
      origLine += seg[2];
      if (i === line && (genCol <= column || !best)) best = { src, line: origLine };
    }
  }
  if (!best) return undefined;
  const source = map.sources[best.src];
  if (typeof source !== 'string') return undefined;
  return { source: (map.sourceRoot ?? '') + source, line: best.line + 1 };
}

/** The 0-based line and column of the first import of the built-in `name` in `code`. */
export function findBuiltinImport(code: string, name: string): { line: number; column: number } | undefined {
  const quoted = `["'\`](?:node:)?${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}["'\`]`;
  const pattern = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)${quoted}`);
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = pattern.exec(lines[i]);
    if (m) return { line: i, column: m.index };
  }
  return undefined;
}

/** The source map of a built file: `<file>.map`, or the file its `sourceMappingURL` names. */
function readSourceMap(file: string, code: string): { map: Record<string, unknown>; dir: string } | undefined {
  const named = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/m.exec(code)?.[1];
  const candidates: string[] = [];
  if (named?.startsWith('data:')) {
    const comma = named.indexOf(',');
    try {
      const body = named.slice(comma + 1);
      const text = /;base64,/.test(named.slice(0, comma + 1)) ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body);
      return { map: JSON.parse(text), dir: path.dirname(file) };
    } catch {
      return undefined;
    }
  }
  if (named) candidates.push(path.resolve(path.dirname(file), decodeURIComponent(named.split('?')[0])));
  candidates.push(`${file}.map`);
  for (const candidate of candidates) {
    try {
      return { map: JSON.parse(readFileSync(candidate, 'utf8')), dir: path.dirname(candidate) };
    } catch {
      continue;
    }
  }
  return undefined;
}

/** The `name` of the nearest `package.json` above `file`, below the filesystem root. */
function packageOf(file: string): { name: string; dir: string } | undefined {
  let dir = path.dirname(file);
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const name = (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name;
        return typeof name === 'string' && name ? { name, dir } : undefined;
      } catch {
        return undefined;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * What to record for the importer of the built-in `name`. A built file with a
 * source map names the source file and line the map gives. A built file of
 * another package with no usable map names that package as well.
 */
export function describeImporter(repoRoot: string, importer: string, name: string): NodeImportSource {
  const file = (importer.startsWith('\0') ? importer.slice(1) : importer).split('?')[0] ?? importer;
  const shown = repoRelative(repoRoot, importer);
  if (!path.isAbsolute(file)) return shown;
  let code: string;
  try {
    code = readFileSync(file, 'utf8');
  } catch {
    return shown;
  }
  const at = findBuiltinImport(code, name);
  const sourceMap = at ? readSourceMap(file, code) : undefined;
  const mapped = at && sourceMap ? mapToSource(sourceMap.map, at.line, at.column) : undefined;
  if (mapped) {
    return { source: `${repoRelative(repoRoot, path.resolve(sourceMap!.dir, mapped.source))}:${mapped.line}`, from: shown };
  }
  const pkg = packageOf(file);
  const own = packageOf(path.join(repoRoot, 'package.json'));
  if (pkg && pkg.dir !== own?.dir) return { source: shown, package: pkg.name };
  return shown;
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
      const out: Record<string, NodeImportSource> = {};
      for (const [name, importers] of seen) {
        const pick = pickImporter(importers);
        if (pick) out[name] = describeImporter(repoRoot, pick, name);
      }
      try {
        writeFileSync(file, `${JSON.stringify(out)}\n`);
      } catch {
        // The build does not depend on this file.
      }
    },
  };
}
