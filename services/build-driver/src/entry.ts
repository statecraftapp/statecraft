// Write the bundle entry and the peer facade files into the scratch directory.

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DriverError, type DriverInput, type InlineOrPath } from './types';

export interface WrittenEntry {
  /** Absolute path of the generated entry. */
  entryFile: string;
  /** Generated files whose relative imports resolve against the repo root. */
  inlineFiles: Set<string>;
  /** Stylesheets the entry imports, absolute. */
  styles: string[];
  /**
   * Absolute path of the prelude the entry imports first. A bundler that
   * hoists chunk imports above the entry's own code (Vite, Rollup, Rolldown
   * and esbuild) must build it as an entry of its own, so it runs before every
   * other chunk. Every bundler must also be told it has side effects: the
   * scratch folder is inside the repo, so a `"sideEffects": false` in the
   * repo's package.json applies to it, and the import would be dropped.
   */
  preludeFile: string;
}

/** The prelude's path and its real path, which a bundler may use instead. */
export function preludePaths(preludeFile: string): Set<string> {
  const paths = new Set([preludeFile]);
  try {
    paths.add(realpathSync(preludeFile));
  } catch {
    // Not written yet: the path as given is enough.
  }
  return paths;
}

/**
 * A Vite, Rollup or Rolldown plugin that loads the prelude as a module with
 * side effects, whatever the repo's package.json says. Put it before the
 * repo's plugins: the first `load` that returns a result wins.
 */
export function preludeSideEffectsPlugin(preludeFile: string) {
  const paths = preludePaths(preludeFile);
  return {
    name: 'statecraft:prelude',
    enforce: 'pre' as const,
    load(id: string) {
      if (!paths.has(id)) return null;
      return { code: readFileSync(preludeFile, 'utf8'), moduleSideEffects: true };
    },
  };
}

function writeInline(
  scratch: string,
  base: string,
  part: InlineOrPath,
  defaultExt: string,
  inlineFiles: Set<string>,
): string {
  if (part.path) return part.path;
  const ext = part.language?.trim() || defaultExt;
  const file = path.join(scratch, `${base}.${ext}`);
  writeFileSync(file, `${part.source ?? ''}\n`);
  inlineFiles.add(file);
  return file;
}

/**
 * Folder `dir` with every symlink resolved, such as `/tmp` to `/private/tmp`
 * on macOS. For a folder that does not exist yet, the longest part that
 * exists is resolved and the rest is added back.
 */
export function realDir(dir: string): string {
  const abs = path.resolve(dir);
  const missing: string[] = [];
  let cursor = abs;
  for (;;) {
    try {
      return path.join(realpathSync(cursor), ...missing.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * `input` with its folders resolved to real paths. A path under one of them
 * moves with it, so the entry and the scratch always share a prefix. A
 * symlinked `--repo-root`, such as `/tmp` on macOS, otherwise gave the entry
 * an import that climbed through the symlink, and Vite, which resolves real
 * paths, found nothing there. Only the folder part named in the input
 * changes: a path that goes through a symlink inside the repo, such as a
 * package under `node_modules`, is left as it is.
 */
export function withRealFolders<T extends DriverInput>(input: T): T {
  const roots = [input.repoRoot, input.configRoot, input.installRoot, input.scratch]
    .filter((r): r is string => !!r)
    .map((r) => ({ from: path.resolve(r), to: realDir(r) }))
    .filter((r) => r.from !== r.to)
    // The longest folder first, so a scratch inside the repo uses its own.
    .sort((a, b) => b.from.length - a.from.length);
  const move = (p: string): string => {
    if (!path.isAbsolute(p)) return p;
    for (const r of roots) {
      if (p === r.from) return r.to;
      if (p.startsWith(r.from + path.sep)) return r.to + p.slice(r.from.length);
    }
    return p;
  };
  const part = (v: InlineOrPath): InlineOrPath => (v.path ? { ...v, path: move(v.path) } : v);
  return {
    ...input,
    repoRoot: move(input.repoRoot),
    configRoot: move(input.configRoot),
    scratch: move(input.scratch),
    ...(input.installRoot ? { installRoot: move(input.installRoot) } : {}),
    ...(input.configFile ? { configFile: move(input.configFile) } : {}),
    entry: part(input.entry),
    ...(input.frame ? { frame: part(input.frame) } : {}),
    ...(input.frameInstall ? { frameInstall: part(input.frameInstall) } : {}),
    styles: (input.styles ?? []).map(move),
    ...(input.aliases ? { aliases: input.aliases.map((a) => (a.path ? { ...a, path: move(a.path) } : a)) } : {}),
    ...(input.classScanner?.config ? { classScanner: { ...input.classScanner, config: move(input.classScanner.config) } } : {}),
  };
}

/**
 * An import specifier for `file`, relative to the entry. Vite's dependency
 * scanner does not follow imports written as absolute paths, so an absolute
 * specifier would hide the repo's dependencies until a frame loads them. A
 * package name, such as `@fontsource/inter`, is left as it is.
 */
function relativeSpecifier(scratch: string, file: string): string {
  if (!path.isAbsolute(file)) return JSON.stringify(file);
  const rel = path.relative(scratch, file).split(path.sep).join('/');
  return JSON.stringify(rel.startsWith('.') ? rel : `./${rel}`);
}

/**
 * Added to the entry a Vite dev server serves. An edit that no module accepts
 * reaches the entry, as it does for a file that exports a component and a
 * constant. Without this, Vite reloads the whole frame. The entry accepts the
 * update and passes the new exports to the frame, which mounts its code again.
 */
const HOT_ACCEPT = [
  'if (import.meta.hot) {',
  '  import.meta.hot.accept((next) => {',
  "    if (next) globalThis.dispatchEvent?.(new CustomEvent('statecraft:entry-update', { detail: next }));",
  '  });',
  '}',
];

/**
 * Added to the entry of a webpack or Rspack live build, which has webpack's
 * hot module replacement. An edit to any module the entry imports reaches the
 * entry, which accepts it and runs again. The new run passes its exports to
 * the frame, which mounts its code again without a reload. `exportsVar` names
 * an object of the entry's exports. The frame client calls
 * `__statecraftHotUpdate` when the build's code changes. It resolves to null
 * when the server has no hot update for this frame.
 */
function webpackHotAccept(exportsVar: string): string[] {
  return [
    // Read into a variable first. With hot updates on, webpack folds a bare
    // `if (import.meta.webpackHot)` to `if (true)`, and a cached copy of the
    // module keeps that after Statecraft turns hot updates off, as it does
    // for Next.js.
    'const __statecraftHot = import.meta.webpackHot;',
    "if (__statecraftHot && typeof __statecraftHot.accept === 'function') {",
    "  if (__statecraftHot.data && __statecraftHot.data.statecraftUpdated) globalThis.dispatchEvent?.(new CustomEvent('statecraft:entry-update', { detail: " + exportsVar + ' }));',
    '  __statecraftHot.dispose((data) => { data.statecraftUpdated = true; });',
    '  __statecraftHot.accept();',
    '  globalThis.__statecraftHotUpdate = () => __statecraftHot.check(true);',
    '}',
  ];
}

export function writeEntry(input: DriverInput, styles: string[], opts: { hot?: boolean | 'webpack' } = {}): WrittenEntry {
  const { scratch, framework } = input;
  const spec = (file: string) => relativeSpecifier(scratch, file);
  mkdirSync(scratch, { recursive: true });
  const inlineFiles = new Set<string>();
  const componentExt = framework === 'vue' ? 'vue' : 'tsx';

  if (!input.entry.path && !input.entry.source) {
    throw new DriverError('No build entry', 'The manifest has neither `build.entry` nor `build.entrySource`.');
  }
  const entry = writeInline(scratch, 'statecraft-entry-source', input.entry, 'ts', inlineFiles);

  const preludeFile = path.join(scratch, 'statecraft-prelude.js');
  writeFileSync(
    preludeFile,
    [
      '// Generated by Statecraft. Runs before every other module in the bundle.',
      "globalThis.process ??= { env: { NODE_ENV: 'production' } };",
      ...(input.prelude ? [input.prelude] : []),
      '',
    ].join('\n'),
  );

  const lines = [
    '// Generated by Statecraft. Rewritten on every build.',
    "import './statecraft-prelude.js';",
    ...styles.map((s) => `import ${spec(s)};`),
  ];
  // For webpack's hot updates, the entry also imports what it exports, so it
  // can pass the new exports to the frame.
  const webpackHot = opts.hot === 'webpack';
  const extras: string[] = [];
  if (input.frameInstall && (input.frameInstall.path || input.frameInstall.source)) {
    const f = writeInline(scratch, 'statecraft-frame-install', input.frameInstall, 'ts', inlineFiles);
    lines.push(`export { default as installFrame } from ${spec(f)};`);
    if (webpackHot) {
      lines.push(`import __statecraftInstallFrame from ${spec(f)};`);
      extras.push('installFrame: __statecraftInstallFrame');
    }
  }
  lines.push(`export * from ${spec(entry)};`);
  if (webpackHot) lines.push(`import * as __statecraftEntry from ${spec(entry)};`);
  if (input.frame && (input.frame.path || input.frame.source)) {
    const f = writeInline(scratch, 'statecraft-frame', input.frame, componentExt, inlineFiles);
    lines.push(`export { default as frameComponent } from ${spec(f)};`);
    if (webpackHot) {
      lines.push(`import __statecraftFrameComponent from ${spec(f)};`);
      extras.push('frameComponent: __statecraftFrameComponent');
    }
  }

  if (webpackHot) {
    lines.push(
      `const __statecraftExports = Object.assign({}, __statecraftEntry, { ${extras.join(', ')} });`,
      ...webpackHotAccept('__statecraftExports'),
    );
  } else if (opts.hot) lines.push(...HOT_ACCEPT);

  const entryFile = path.join(scratch, 'statecraft-entry.js');
  writeFileSync(entryFile, `${lines.join('\n')}\n`);
  return { entryFile, inlineFiles, styles, preludeFile };
}

/** File name, without extension, for a peer facade: `react/jsx-runtime` -> `react__jsx-runtime`. */
export function peerFileStem(specifier: string): string {
  return specifier.replaceAll('/', '__');
}
