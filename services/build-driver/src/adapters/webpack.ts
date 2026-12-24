// Build with the user's own webpack or Rspack, and their own config file.
//
// The user's config decides how code compiles: loaders, plugins, aliases, CSS
// and defines. Statecraft decides only what comes out: ES module entries for
// the bundle and the peer facades, one shared runtime so they share one copy
// of React, and one stylesheet. Rspack's API matches webpack's, so one adapter
// serves both. Rsbuild turns its own config into an Rspack config, and Next.js
// creates a webpack config (see `nextjs.ts`). Both then go through the same
// steps.

import { resolveAliases, webpackAliases } from '../aliases';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { peerFileStem, preludePaths, writeEntry, type WrittenEntry } from '../entry';
import { STYLESHEET } from '../frameSources';
import { externalsError } from '../repoExternals';
import { ownRuntimeWarning, planPeers, REACT_SHIM_EXTERNALS, type PeerPlan } from '../peers';
import { realPath } from '../liveServer';
import { importFromRepo, majorOf } from '../resolvePackage';
import { pickConfig } from '../pickConfig';
import { loadNextBundler, loadNextConfig } from './nextjs';
import { DriverError, TOO_OLD_SUGGESTION, type DriverInput, type DriverSuccess, type DriverWarning } from '../types';
import { setUserPlugins, warn } from '../failure';
import { writeWebpackPackageExports } from '../packageExports';
import { liveExportFixPlugin } from './webpackLiveExportFix';

/* eslint-disable @typescript-eslint/no-explicit-any */

export type WebpackKind = 'webpack' | 'rspack' | 'rsbuild' | 'nextjs';

const LABEL: Record<WebpackKind, string> = { webpack: 'webpack', rspack: 'Rspack', rsbuild: 'Rsbuild', nextjs: 'Next.js' };
const PACKAGE: Record<WebpackKind, string> = {
  webpack: 'webpack',
  rspack: '@rspack/core',
  rsbuild: '@rsbuild/core',
  nextjs: 'next',
};

export interface LoadedBundler {
  kind: WebpackKind;
  version: string;
  /** `webpack(config)` or `rspack(config)`. */
  create: (config: any) => any;
  /** The loaded package: `webpack`, `@rspack/core` or `@rsbuild/core`, or for Next.js its loader. */
  mod: any;
  DefinePlugin: new (defs: Record<string, string>) => unknown;
}

/** Load the repo's own webpack, Rspack or Rsbuild. Rsbuild brings its own Rspack. */
export async function loadBundler(kind: WebpackKind, configRoot: string): Promise<LoadedBundler> {
  if (kind === 'nextjs') {
    const next = loadNextBundler(configRoot);
    return { kind, version: next.version, create: next.create, mod: next, DefinePlugin: next.DefinePlugin };
  }
  const pkg = PACKAGE[kind];
  const loaded = await importFromRepo<any>(pkg, configRoot);
  if (!loaded) {
    throw new DriverError(
      `${LABEL[kind]} is not installed`,
      `Could not find the \`${pkg}\` package from \`${configRoot}\`.`,
      'Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml.',
    );
  }
  const mod = loaded.mod;
  const create = kind === 'webpack' ? (mod.default ?? mod) : (mod.rspack ?? mod.default?.rspack ?? mod.default);
  // Rspack's `version` is the webpack version it matches. Its own is `rspackVersion`.
  const version =
    kind === 'rsbuild'
      ? `${loaded.version} (Rspack ${create?.rspackVersion ?? 'unknown'})`
      : String((kind === 'rspack' ? create?.rspackVersion : create?.version) ?? loaded.version);
  if (typeof create !== 'function') {
    throw new DriverError(`${LABEL[kind]} did not load`, `\`${pkg}\` ${version} does not export a compiler function.`);
  }
  if (kind === 'webpack' && majorOf(version) < 5) {
    throw new DriverError(
      'webpack is too old',
      `webpack ${version} is installed. Statecraft needs webpack 5 or later, which can write ES modules.`,
      'Upgrade the repo to webpack 5 with webpack\'s migration guide at https://webpack.js.org/migrate/5/. ' +
        'Until then, remove `build.bundler` from statecraft.yaml to build with Statecraft\'s own bundler.',
    );
  }
  if (kind === 'rspack' && majorOf(version) < 1) {
    throw new DriverError('Rspack is too old', `Rspack ${version} is installed. Statecraft needs Rspack 1 or later.`, TOO_OLD_SUGGESTION);
  }
  if (kind === 'rsbuild' && majorOf(loaded.version) < 1) {
    throw new DriverError('Rsbuild is too old', `Rsbuild ${loaded.version} is installed. Statecraft needs Rsbuild 1 or later.`, TOO_OLD_SUGGESTION);
  }
  return { kind, version, create, mod, DefinePlugin: create.DefinePlugin ?? mod.DefinePlugin };
}

export interface LoadedConfig {
  config: Record<string, any>;
  /** The config file used, when known. */
  file: string | null;
  /** Rules derived from the repo's config, added before its own rules. */
  extraRules?: any[];
  /** What loading the config changed or left out, for the build log. */
  notes?: string[];
  /** Absolute URL prefixes the config writes into CSS for files in the output folder. */
  cssUrlPrefixes?: string[];
  /** webpack layer for the entries, such as Next's App Router browser layer. */
  entryLayer?: string;
}

/**
 * Load the config file named by `build.bundlerConfig`, and call it the way
 * webpack's and Rspack's command lines do when it exports a function.
 */
export async function loadUserConfig(
  input: DriverInput,
  bundler: LoadedBundler,
): Promise<LoadedConfig> {
  const kind = bundler.kind;
  if (kind === 'rsbuild') return loadRsbuildConfig(input, bundler);
  if (kind === 'nextjs') return loadNextConfig(input, bundler.mod);
  if (!input.configFile) {
    throw new DriverError(
      'No bundler config',
      `\`build.bundler: ${kind}\` needs the config file to use.`,
      `Set \`build.bundlerConfig\` in statecraft.yaml, for example \`${kind}.config.js\`.`,
    );
  }
  if (!existsSync(input.configFile)) {
    throw new DriverError('Bundler config not found', `\`${input.configFile}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  const mod = (await import(pathToFileURL(input.configFile).href)) as any;
  let config = mod.default ?? mod;
  if (config && config.__esModule && config.default) config = config.default;
  const prefix = kind === 'webpack' ? 'WEBPACK' : 'RSPACK';
  const env = { [`${prefix}_BUNDLE`]: true, [`${prefix}_BUILD`]: true };
  if (typeof config === 'function') config = await config(env, { mode: 'production', env });
  config = await config;
  config = pickConfig(config, input, (c: any, i) => c?.name ?? `entry ${i}`);
  if (!config || typeof config !== 'object') {
    throw new DriverError('Bundler config is empty', `\`${input.configFile}\` does not export a configuration.`);
  }
  return { config, file: input.configFile };
}

/**
 * Rsbuild's own Rspack config for a production build. Rsbuild finds
 * `rsbuild.config.*` itself unless `build.bundlerConfig` names a file.
 */
async function loadRsbuildConfig(input: DriverInput, bundler: LoadedBundler): Promise<LoadedConfig> {
  const { loadConfig, createRsbuild } = bundler.mod;
  // Without `command`, Rsbuild reads it from `process.argv[2]`, which is the
  // driver's own argument. Live builds are watch builds, so `build` fits both.
  const loaded = await loadConfig({
    cwd: input.configRoot,
    path: input.configFile,
    envMode: 'production',
    command: 'build',
  });
  const rsbuild = await createRsbuild({ cwd: input.configRoot, rsbuildConfig: loaded.content });
  const configs: any[] = await rsbuild.initConfigs();
  const config = pickConfig(configs, input, (c: any, i) => `environment \`${c?.name ?? i}\``);
  return { config, file: loaded.filePath ?? null };
}

/**
 * A peer facade. `export *` lets the bundler read the package's export names
 * for the browser build it picks. The default export is passed on only when
 * the package has one.
 */
function facadeSource(specifier: string): string {
  const spec = JSON.stringify(specifier);
  return [
    `export * from ${spec};`,
    `import * as ns from ${spec};`,
    "const d = Reflect.get(ns, 'default');",
    'export default d === undefined ? ns : d;',
    '',
  ].join('\n');
}

export interface PreparedConfig {
  config: Record<string, any>;
  written: WrittenEntry;
  peers: PeerPlan | null;
  outDir: string;
  keptPlugins: string[];
  droppedPlugins: string[];
  warnings: DriverWarning[];
}

export const pluginName = (p: any): string => {
  const ctor = p?.constructor?.name;
  if (ctor && ctor !== 'Object' && ctor !== 'Function') return String(ctor);
  return String(p?.name || ctor || 'unnamed');
};

/**
 * The user's config with Statecraft's output settings. `extraRules` are added
 * first, so a rule with `enforce: 'pre'` runs before the user's loaders.
 */
export function prepareConfig(
  input: DriverInput,
  user: Record<string, any>,
  bundler: LoadedBundler,
  extraRules: any[] = [],
  entryLayer?: string,
  opts: { hot?: boolean } = {},
): PreparedConfig {
  const warnings: DriverWarning[] = [];
  const written = writeEntry(input, input.styles, { hot: opts.hot ? 'webpack' : false });

  const peers = planPeers(input.configRoot, input.scratch, { framework: input.framework });
  for (const [spec, file] of peers?.facades ?? []) writeFileSync(file, facadeSource(peers.targets.get(spec) ?? spec));
  const ownPeers = peers !== null && peers.facades.size > 0;
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const external = [
    ...new Set([
      ...input.externals,
      ...(input.framework === 'react' ? REACT_SHIM_EXTERNALS : []),
      ...(ownPeers ? [] : input.fallbackExternals),
    ]),
  ];

  const entryOf = (file: string) => (entryLayer ? { import: file, layer: entryLayer } : file);
  const entry: Record<string, string | { import: string; layer: string }> = { bundle: entryOf(written.entryFile) };
  for (const [spec, file] of peers?.facades ?? []) entry[`peers/${peerFileStem(spec)}`] = entryOf(file);
  const fixedChunkNames = new Set([...Object.keys(entry), 'runtime']);

  const excluded = (name: string) => input.pluginExclude.includes(name);
  const kept: any[] = [];
  const dropped: string[] = [];
  for (const p of user.plugins ?? []) {
    if (!p) continue;
    if (excluded(pluginName(p))) dropped.push(pluginName(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName));

  // Relative imports in inline sources from the manifest resolve against the
  // repo root, as if the file were there.
  const inlineFiles = written.inlineFiles;
  const inlineSources = {
    apply(compiler: any) {
      compiler.hooks.normalModuleFactory.tap('statecraft:inline-sources', (factory: any) => {
        factory.hooks.beforeResolve.tap('statecraft:inline-sources', (data: any) => {
          const issuer = data?.contextInfo?.issuer;
          if (issuer && inlineFiles.has(issuer) && typeof data.request === 'string' && data.request.startsWith('.')) {
            data.request = path.resolve(input.repoRoot, data.request);
          }
        });
      });
    },
  };

  const defines: Record<string, string> = {};
  for (const [k, v] of input.defines) defines[k] = v;

  const preludeFiles = preludePaths(written.preludeFile);
  const entryFiles = preludePaths(written.entryFile);
  const outDir = path.join(input.scratch, 'dist');
  const {
    entry: _entry,
    output: userOutput = {},
    devServer: _devServer,
    watch: _watch,
    plugins: _plugins,
    externals: _externals,
    externalsType: _externalsType,
    ...rest
  } = user;
  const config: Record<string, any> = {
    ...rest,
    mode: 'production',
    context: user.context ?? input.configRoot,
    entry,
    devtool: input.sourcemap ? 'source-map' : false,
    // A persistent cache the repo turns on goes in the scratch folder. In the
    // repo's `node_modules/.cache`, the publish build, the live build and the
    // app's own builds share one cache and reuse each other's module graphs.
    cache: ownedCache(user.cache, input.scratch, input.cacheDir),
    experiments: {
      ...(user.experiments ?? {}),
      ...(user.experiments?.cache !== undefined ? { cache: ownedCache(user.experiments.cache, input.scratch, input.cacheDir) } : {}),
      outputModule: true,
    },
    output: {
      ...userOutput,
      path: outDir,
      // Entries and the runtime keep fixed names. Other chunks loaded at start
      // also use `filename`; they go to `assets/` with a hash. This is set
      // here, not in `splitChunks.filename`, which Rspack 1 does not accept.
      filename: (pathData: { chunk?: { name?: string | null } }) =>
        fixedChunkNames.has(pathData.chunk?.name ?? '') ? '[name].js' : 'assets/[name]-[contenthash].js',
      chunkFilename: 'assets/[name]-[contenthash].js',
      // With a function for `filename`, native CSS defaults to `[id].css`.
      // Older webpack 5 releases reject these keys, and only native CSS uses them.
      ...(bundler.kind === 'rspack' || bundler.kind === 'rsbuild' || user.experiments?.css
        ? { cssFilename: '[name].css', cssChunkFilename: 'assets/[name]-[contenthash].css' }
        : {}),
      assetModuleFilename: userOutput.assetModuleFilename ?? 'assets/[name]-[hash][ext]',
      module: true,
      library: { type: 'module' },
      // Next.js, for one, allows only its own library type.
      enabledLibraryTypes: [...new Set([...(userOutput.enabledLibraryTypes ?? []), 'module'])],
      chunkFormat: 'module',
      chunkLoading: 'import',
      publicPath: 'auto',
      clean: true,
    },
    // Every entry shares one runtime and one copy of each module, so a frame
    // that maps `react` to `peers/react.js` gets the components' React.
    optimization: {
      ...(user.optimization ?? {}),
      runtimeChunk: 'single',
      splitChunks: { chunks: 'all', minSize: 0, cacheGroups: { default: false } },
    },
    // Statecraft's entry and peer files are in the scratch folder. In a
    // workspace whose package manager does not hoist, such as pnpm, the
    // app's packages are only in the config folder's `node_modules`.
    resolve: {
      ...(user.resolve ?? {}),
      alias: webpackAliases(resolveAliases(input), user.resolve?.alias),
      modules: [...new Set([...(user.resolve?.modules ?? ['node_modules']), path.join(input.configRoot, 'node_modules')])],
    },
    externalsType: 'module',
    externals: Object.fromEntries(external.map((s) => [s, s])),
    module: {
      ...(user.module ?? {}),
      rules: [
        // Keeps the prelude when the repo's package.json says `"sideEffects": false`.
        { test: (file: string) => preludeFiles.has(file), sideEffects: true },
        // Keeps the `build.styles` stylesheets the entry imports. A package
        // that says `"sideEffects": false`, such as a design-token package,
        // would otherwise have its stylesheet left out of `bundle.css`.
        { test: STYLESHEET, issuer: (file: string) => entryFiles.has(file), sideEffects: true },
        ...extraRules,
        ...(user.module?.rules ?? []),
      ],
    },
    plugins: [
      inlineSources,
      // Rspack parses in Rust, so this applies to webpack's own parser only.
      ...(bundler.kind === 'webpack' || bundler.kind === 'nextjs' ? [liveExportFixPlugin] : []),
      ...(Object.keys(defines).length > 0 ? [new bundler.DefinePlugin(defines)] : []),
      ...limitChunkCount(bundler),
      ...kept,
    ],
  };

  return {
    config,
    written,
    peers,
    outDir,
    keptPlugins: kept.map(pluginName),
    droppedPlugins: dropped,
    warnings,
  };
}

/**
 * The most chunks a build may write. Each lazy `import()` makes its own chunk,
 * so an icon set loaded by name, such as `lucide-react/dynamic`, writes one
 * file per icon. Past this number, webpack and Rspack join the smallest chunks.
 * A build with fewer chunks is not changed.
 */
export const MAX_CHUNKS = 400;

function limitChunkCount(bundler: LoadedBundler): unknown[] {
  const Plugin = (bundler.create as any)?.optimize?.LimitChunkCountPlugin ?? bundler.mod?.optimize?.LimitChunkCountPlugin;
  return typeof Plugin === 'function' ? [new Plugin({ maxChunks: MAX_CHUNKS })] : [];
}

/** Run one build. Rejects with the bundler's errors. */
export function runOnce(
  bundler: LoadedBundler,
  config: Record<string, any>,
  paths?: BuildPaths,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const compiler = bundler.create(config);
    compiler.run((err: unknown, stats: any) => {
      compiler.close(() => {
        if (err) return reject(err);
        if (stats.hasErrors()) return reject(buildErrors(bundler, stats, paths));
        resolve(stats);
      });
    });
  });
}

/** Next's wording, in every form, when server-only code reaches a client module. */
const SERVER_ONLY_IN_CLIENT = /marked with "use client"/;

/**
 * For each error about server-only code in the browser build, the file the
 * entry imports that leads to it, and the file with the server-only code.
 * Paths are relative to `repoRoot`.
 */
export function serverOnlyChains(stats: any, scratch: string, repoRoot: string): { imported: string; reaches: string }[] {
  const compilation = stats?.compilation;
  const graph = compilation?.moduleGraph;
  if (!graph) return [];
  const ours = (m: any) => typeof m?.resource === 'string' && m.resource.startsWith(`${scratch}${path.sep}`);
  const rel = (f: string) => path.relative(repoRoot, f.split('?')[0]).split(path.sep).join('/');
  const out = new Map<string, { imported: string; reaches: string }>();
  for (const error of compilation.errors ?? []) {
    if (!SERVER_ONLY_IN_CLIENT.test(String(error?.message ?? ''))) continue;
    const failing = error.module;
    if (typeof failing?.resource !== 'string') continue;
    // Follow every importer, not only the first, so each file in the entry
    // that leads here is named.
    const seen = new Set<any>([failing]);
    const queue = [failing];
    while (queue.length > 0) {
      const m = queue.shift();
      for (const c of graph.getIncomingConnections(m) ?? []) {
        const from = c.originModule;
        if (!from) continue;
        if (ours(from)) {
          if (typeof m.resource !== 'string') continue;
          const chain = { imported: rel(m.resource), reaches: rel(failing.resource) };
          out.set(`${chain.imported}\0${chain.reaches}`, chain);
        } else if (!seen.has(from)) {
          seen.add(from);
          queue.push(from);
        }
      }
    }
  }
  return [...out.values()];
}

/** Folders for error messages, and the repo's own `externals` setting. */
/**
 * The repo's cache setting with its folder moved into `cacheDir`, or into the
 * scratch folder when there is none:
 * `cacheDirectory` for webpack's `filesystem` cache, `storage.directory` for
 * Rspack's `persistent` cache. A memory cache, or none, is kept as it is.
 */
export function ownedCache(cache: unknown, scratch: string, cacheDir?: string): unknown {
  if (!cache || typeof cache !== 'object') return cache;
  const c = cache as Record<string, any>;
  // The daemon gives a folder outside the repo for a live build, whose
  // scratch is removed after each build.
  const directory = cacheDir ?? path.join(scratch, 'bundler-cache');
  // `cacheLocation` overrides `cacheDirectory`, so it is removed.
  if (c.type === 'filesystem') {
    const { cacheLocation: _cacheLocation, ...rest } = c;
    return { ...rest, cacheDirectory: directory };
  }
  if (c.type === 'persistent') return { ...c, storage: { ...(c.storage ?? {}), type: 'filesystem', directory } };
  return cache;
}

/**
 * The cache setting for a watch with hot updates turned off. Loaders such as
 * `mini-css-extract-plugin`'s write hot-update code into a module when hot
 * updates are on, and a persistent cache would hand those modules back. The
 * watch without them gets a cache of its own: a separate `name` for webpack's
 * `filesystem` cache, a separate `version` for Rspack's `persistent` cache.
 */
export function cacheWithoutHot(cache: unknown): unknown {
  if (!cache || typeof cache !== 'object') return cache;
  const c = cache as Record<string, any>;
  if (c.type === 'filesystem') return { ...c, name: `${c.name ?? 'default'}-statecraft-no-hot` };
  if (c.type === 'persistent') return { ...c, version: `${c.version ?? ''}-statecraft-no-hot` };
  return cache;
}

export interface BuildPaths {
  scratch: string;
  repoRoot: string;
  externals?: unknown;
}

export function buildErrors(
  bundler: LoadedBundler,
  stats: any,
  paths?: BuildPaths,
): DriverError {
  const json = stats.toJson({ all: false, errors: true });
  const errors: any[] = json.errors ?? [];
  const text = errors
    .slice(0, 5)
    .map((e) => (typeof e === 'string' ? e : [e.moduleName, e.message].filter(Boolean).join('\n')))
    .join('\n\n');
  const chains = paths ? serverOnlyChains(stats, paths.scratch, paths.repoRoot) : [];
  if (chains.length > 0) {
    const lines = chains.map((c) => (c.imported === c.reaches ? `- \`${c.imported}\`` : `- \`${c.imported}\`, which leads to \`${c.reaches}\``));
    return new DriverError(
      'The entry includes server code',
      [
        'These files in the entry lead to code that runs only on the server, such as `next/cache` or `next/headers`:',
        ...lines,
        '',
        'Server components cannot be used in frames, because frames run in the browser.',
        '',
        text,
      ].join('\n'),
      'Remove the exports from these files from `build.entry` or `build.entrySource` in statecraft.yaml. Export the client components they use instead.',
    );
  }
  const external = externalsError(text, paths?.externals);
  if (external) return external;
  return new DriverError(
    `${LABEL[bundler.kind]} build failed`,
    text || 'The bundler reported errors.',
    'If a plugin in your config is only needed for the whole app, add its name to `build.pluginFilter.exclude` in statecraft.yaml.',
  );
}

const SKIP_URL = /^(data:|#|\/|[a-z][a-z0-9+.-]*:)/i;

/**
 * Join the stylesheets the `bundle` entry loads into `bundle.css`, with each
 * relative `url()` rewritten for its new folder. A URL that starts with one of
 * `prefixes`, such as Next.js's `/_next/`, points at a file in the output
 * folder and becomes relative too. Returns whether there is a stylesheet.
 */
export function writeBundleCss(stats: any, outDir: string, prefixes: string[] = []): boolean {
  const json = stats.toJson({ all: false, entrypoints: true });
  const assets: Array<string | { name: string }> = json.entrypoints?.bundle?.assets ?? [];
  const css = assets.map((a) => (typeof a === 'string' ? a : a.name)).filter((n) => n.endsWith('.css'));
  const target = path.join(outDir, 'bundle.css');
  if (css.length === 1 && css[0] === 'bundle.css' && prefixes.length === 0) return true;
  if (css.length === 0) {
    rmSync(target, { force: true });
    return false;
  }
  const parts = css.map((name) => {
    const file = path.join(outDir, name);
    const dir = path.dirname(file);
    const code = readFileSync(file, 'utf8');
    return code.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (whole, quote: string, url: string) => {
      const prefix = prefixes.find((p) => url.startsWith(p));
      if (prefix) return `url(${quote}${url.slice(prefix.length)}${quote})`;
      if (SKIP_URL.test(url) || dir === outDir) return whole;
      const rel = path.relative(outDir, path.resolve(dir, url)).split(path.sep).join('/');
      return `url(${quote}${rel}${quote})`;
    });
  });
  writeFileSync(target, parts.join('\n'));
  return true;
}

export function peerFiles(peers: PeerPlan | null, outDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}

export async function buildWithWebpack(input: DriverInput, kind: WebpackKind): Promise<DriverSuccess> {
  // Configs and loaders such as Babel resolve paths from the current folder,
  // as they do when run from the repo's own scripts.
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const bundler = await loadBundler(kind, input.configRoot);
  const loaded = await loadUserConfig(input, bundler);
  const prepared = prepareConfig(input, loaded.config, bundler, loaded.extraRules ?? [], loaded.entryLayer);
  const stats = await runOnce(bundler, prepared.config, {
    scratch: realPath(input.scratch),
    repoRoot: realPath(input.repoRoot),
    externals: loaded.config?.externals,
  });

  const warnings = [...prepared.warnings];
  writeWebpackPackageExports(stats, input.scratch);
  const hasCss = writeBundleCss(stats, prepared.outDir, loaded.cssUrlPrefixes);
  if (!existsSync(path.join(prepared.outDir, 'bundle.js'))) {
    throw new DriverError('Bundle output missing', `${LABEL[kind]} finished but did not write ${path.join(prepared.outDir, 'bundle.js')}.`);
  }
  if (!hasCss) {
    warnings.push({
      code: 'no_stylesheet',
      message:
        'The bundle has no separate stylesheet. CSS that your config injects with JavaScript (style-loader) still works in frames. If your app imports a global stylesheet in its entry file, list it in `build.styles` in statecraft.yaml.',
    });
  }
  const notes = [
    ...(loaded.notes ?? []),
    `Used ${prepared.keptPlugins.length} plugin${prepared.keptPlugins.length === 1 ? '' : 's'} from your ${LABEL[kind]} config: ${prepared.keptPlugins.join(', ') || 'none'}.`,
  ];
  if (prepared.droppedPlugins.length > 0) {
    notes.push(`Left out ${prepared.droppedPlugins.length} plugin${prepared.droppedPlugins.length === 1 ? '' : 's'} listed in build.pluginFilter.exclude: ${prepared.droppedPlugins.join(', ')}.`);
  }
  const statsWarnings = stats.toJson({ all: false, warnings: true }).warnings ?? [];
  if (statsWarnings.length > 0) notes.push(`${LABEL[kind]} reported ${statsWarnings.length} warning${statsWarnings.length === 1 ? '' : 's'}.`);

  return {
    ok: true,
    bundler: kind,
    bundlerVersion: bundler.version,
    configFile: loaded.file,
    peers: peerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => (path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s)),
    droppedPlugins: prepared.droppedPlugins,
    notes,
    warnings,
  };
}
