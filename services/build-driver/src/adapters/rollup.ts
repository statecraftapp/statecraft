// Build with the repo's own Rollup and Rollup config.
//
// Rollup's own `loadConfigFile` reads the config named by `build.bundlerConfig`,
// as `rollup -c` does. A config that exports a list needs
// `build.bundlerConfigIndex`. The config's plugins decide how code compiles.
// Statecraft sets only the inputs, the externals and the output: ES modules in
// one folder, with the peer facades and one stylesheet.
//
// Library configs usually leave React out of the bundle. Statecraft bundles it
// into `peers/`, as it does for every bundler, so the config must resolve
// packages from node_modules and convert CommonJS (React is CommonJS). Without
// those plugins the build fails with a message that names them.

import { applyAlias, resolveAliases } from '../aliases';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { peerFileStem, preludeSideEffectsPlugin, writeEntry } from '../entry';
import { nodeImportsPlugin } from '../nodeImports';
import { packageExportsPlugin } from '../packageExports';
import { addFrameSources, STYLESHEET } from '../frameSources';
import { ownRuntimeWarning, peerFacadePlugin, planPeers, REACT_SHIM_EXTERNALS, type PeerPlan } from '../peers';
import { createLiveServer, prepareLiveFolder, realPath } from '../liveServer';
import { pickConfig } from '../pickConfig';
import { majorOf } from '../resolvePackage';
import type { ServeInput } from '../serve';
import { DriverError, TOO_OLD_SUGGESTION, type DriverInput, type DriverSuccess, type DriverWarning } from '../types';
import { setUserPlugins, warn } from '../failure';
import { vueFlagDefaults, vueFlagsRollupPlugin } from '../vueFlags';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface LoadedRollup {
  rollup: any;
  loadConfigFile: (file: string, commandOptions?: Record<string, unknown>, watchMode?: boolean) => Promise<any>;
  version: string;
}

export async function loadRollup(configRoot: string): Promise<LoadedRollup> {
  const require = createRequire(path.join(configRoot, 'package.json'));
  let main: string;
  let loader: string;
  try {
    main = require.resolve('rollup');
    loader = require.resolve('rollup/loadConfigFile');
  } catch {
    throw new DriverError(
      'Rollup is not installed',
      `Could not find the \`rollup\` package from \`${configRoot}\`.`,
      'Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml.',
    );
  }
  const rollup = await import(pathToFileURL(main).href);
  const version = String(rollup.VERSION ?? rollup.default?.VERSION ?? '0.0.0');
  if (majorOf(version) < 3) {
    throw new DriverError('Rollup is too old', `Rollup ${version} is installed. Statecraft needs Rollup 3 or later.`, TOO_OLD_SUGGESTION);
  }
  const loaderMod = await import(pathToFileURL(loader).href);
  return {
    rollup: rollup.rollup ? rollup : rollup.default,
    loadConfigFile: loaderMod.loadConfigFile ?? loaderMod.default?.loadConfigFile,
    version,
  };
}

const describeConfig = (c: any): string => {
  const input = typeof c?.input === 'string' ? c.input : JSON.stringify(c?.input ?? null);
  const outputs: any[] = Array.isArray(c?.output) ? c.output : c?.output ? [c.output] : [];
  const files = outputs.map((o) => o.file ?? o.dir).filter(Boolean);
  return `input ${input}${files.length ? `, output ${files.join(', ')}` : ''}`;
};

export async function loadRollupConfig(input: DriverInput, loaded: LoadedRollup, watchMode: boolean): Promise<any> {
  if (!input.configFile) {
    throw new DriverError(
      'No bundler config',
      '`build.bundler: rollup` needs the config file to use.',
      'Set `build.bundlerConfig` in statecraft.yaml, for example `rollup.config.mjs`.',
    );
  }
  if (!existsSync(input.configFile)) {
    throw new DriverError('Bundler config not found', `\`${input.configFile}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  // The options Rollup's own command line passes as `commandLineArgs` for
  // `rollup -c <file>`, or `rollup -c <file> --watch` for live builds. In
  // watch mode the command line also sets `ROLLUP_WATCH`.
  const config = path.relative(input.configRoot, input.configFile);
  const commandOptions = { _: [], c: config, config, ...(watchMode ? { w: true, watch: true } : {}) };
  if (watchMode) process.env.ROLLUP_WATCH = 'true';
  const result = await loaded.loadConfigFile(input.configFile, commandOptions, watchMode);
  result.warnings?.flush?.();
  const options: any[] = result.options ?? [];
  if (options.length === 0) {
    throw new DriverError('Bundler config is empty', `\`${input.configFile}\` does not export a configuration.`);
  }
  return pickConfig(options.length === 1 ? options[0] : options, input, describeConfig);
}

const pluginName = (p: any): string => String(p?.name ?? 'unnamed');
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface PreparedRollup {
  options: any;
  outDir: string;
  peers: PeerPlan | null;
  kept: string[];
  dropped: string[];
  warnings: DriverWarning[];
}

/**
 * The user's config with Statecraft's inputs and output. With `frameFolders`,
 * stylesheets get the frame folders as Tailwind sources and are compiled
 * again on every rebuild, so new classes in frames are found.
 */
export function prepareRollup(input: DriverInput, user: any, frameFolders: string[] = []): PreparedRollup {
  const live = frameFolders.length > 0;
  const warnings: DriverWarning[] = [];
  const written = writeEntry(input, input.styles);
  const peers = planPeers(input.configRoot, input.scratch, { live, framework: input.framework });
  const ownPeers = peers !== null && peers.facades.size > 0;
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);
  const external = new Set([
    ...input.externals,
    ...(input.framework === 'react' ? REACT_SHIM_EXTERNALS : []),
    ...(ownPeers ? [] : input.fallbackExternals),
  ]);

  const entries: Record<string, string> = { bundle: written.entryFile, 'statecraft-prelude': written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entries[`peers/${peerFileStem(spec)}`] = file;

  const kept: any[] = [];
  const dropped: string[] = [];
  for (const p of user.plugins ?? []) {
    if (!p) continue;
    if (input.pluginExclude.includes(pluginName(p))) dropped.push(pluginName(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName));

  // Rollup has no defines of its own. React picks its production build from
  // `process.env.NODE_ENV`.
  const defines: [string, string][] = [['process.env.NODE_ENV', '"production"'], ...input.defines];
  const definePattern = new RegExp(`(?<![\\w$.])(${defines.map(([k]) => escapeRegExp(k)).join('|')})(?![\\w$])`, 'g');
  const defineValues = new Map(defines);

  const inlineFiles = written.inlineFiles;
  const aliases = resolveAliases(input);
  const statecraftFirst = {
    name: 'statecraft:inputs',
    async resolveId(this: any, source: string, importer?: string) {
      if (external.has(source)) return { id: source, external: true };
      const aliased = applyAlias(aliases, source);
      if (aliased !== null) return this.resolve(aliased, importer, { skipSelf: true });
      // Relative imports in inline sources from the manifest resolve against
      // the repo root, as if the file were there.
      if (importer && inlineFiles.has(importer) && source.startsWith('.')) {
        return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
      }
      return null;
    },
    transform(this: any, code: string, id: string) {
      if (frameFolders.length > 0 && STYLESHEET.test(id)) {
        const out = addFrameSources(code, id, {
          folders: frameFolders,
          scratch: input.scratch,
          scanner: input.classScanner,
          styles: input.styles,
        });
        if (out !== null) {
          for (const f of frameFolders) this.addWatchFile(f);
          return { code: out, map: null };
        }
        return null;
      }
      if (!/\.(m|c)?[jt]sx?$/.test(id) || !definePattern.test(code)) return null;
      definePattern.lastIndex = 0;
      return { code: code.replace(definePattern, (k) => defineValues.get(k) ?? k), map: null };
    },
    // A frame's new classes do not change the stylesheet's own file, so
    // compile stylesheets again on every rebuild.
    shouldTransformCachedModule({ id }: { id: string }) {
      return frameFolders.length > 0 && STYLESHEET.test(id) ? true : null;
    },
  };

  // Join every stylesheet the build emits into `bundle.css`.
  const joinCss = {
    name: 'statecraft:bundle-css',
    generateBundle(_options: unknown, bundle: Record<string, any>) {
      const css = Object.values(bundle).filter((f) => f.type === 'asset' && f.fileName.endsWith('.css'));
      if (css.length === 0) return;
      const text = css.map((f) => (typeof f.source === 'string' ? f.source : Buffer.from(f.source).toString('utf8'))).join('\n');
      for (const f of css) delete bundle[f.fileName];
      (this as any).emitFile({ type: 'asset', fileName: 'bundle.css', source: text });
    },
  };

  const outDir = path.join(input.scratch, 'dist');
  const outputs: any[] = Array.isArray(user.output) ? user.output : user.output ? [user.output] : [];
  const base = outputs.find((o) => ['es', 'esm', 'module'].includes(o.format)) ?? outputs[0] ?? {};
  const {
    file: _file,
    dir: _dir,
    format: _format,
    name: _name,
    globals: _globals,
    exports: _exports,
    preserveModules: _preserveModules,
    preserveModulesRoot: _preserveModulesRoot,
    inlineDynamicImports: _inlineDynamicImports,
    manualChunks: _manualChunks,
    entryFileNames: _entryFileNames,
    chunkFileNames: _chunkFileNames,
    assetFileNames: _assetFileNames,
    sourcemap: _sourcemap,
    plugins: outputPlugins = [],
    ...outputRest
  } = base;

  const { input: _input, output: _output, external: _external, plugins: _plugins, watch: _watch, cache: _cache, ...rest } = user;
  const options = {
    ...rest,
    input: entries,
    preserveEntrySignatures: 'strict',
    plugins: [nodeImportsPlugin(input.scratch, input.repoRoot),
      packageExportsPlugin(input.scratch, input.repoRoot, written.entryFile), preludeSideEffectsPlugin(written.preludeFile), statecraftFirst, ...(peers ? [peerFacadePlugin(peers, input.configRoot)] : []), ...kept, vueFlagsRollupPlugin(vueFlagDefaults(input)), joinCss],
    // Rollup only generates the output in memory, and Statecraft writes the
    // files to its own folder (see `writeOutput`). `dir` is the config's own
    // output folder, because plugins use it: @rollup/plugin-typescript checks
    // the tsconfig's folders against it, and rollup-plugin-postcss extracts CSS
    // only when it is set. Nothing is written there.
    output: {
      ...outputRest,
      dir: path.resolve(realPath(input.configRoot), _dir ?? (_file ? path.dirname(_file) : 'dist')),
      format: 'es',
      entryFileNames: '[name].js',
      // Live frames: plugins such as rollup-plugin-postcss add the CSS to every
      // chunk's hash, so hashed names would change all the JavaScript on each
      // CSS change and reload the frame. The live server sends no-store.
      chunkFileNames: live ? 'assets/[name].js' : 'assets/[name]-[hash].js',
      assetFileNames: live ? 'assets/[name][extname]' : 'assets/[name]-[hash][extname]',
      sourcemap: input.sourcemap ?? false,
      // Output plugins only post-process the files, for example to minify
      // them. Live frames leave them out, as webpack's live mode leaves out
      // minifying: terser alone takes over a second on each rebuild.
      plugins: live ? [] : outputPlugins.filter((p: any) => p && !input.pluginExclude.includes(pluginName(p))),
    },
  };
  return { options, outDir, peers, kept: kept.map(pluginName), dropped, warnings };
}

const DECLARATION = /\.d\.[cm]?ts(\.map)?$/;

/**
 * Generate the output in memory and write it to `outDir`, leaving out type
 * declarations. Files from an earlier build that are not in this one are
 * removed after the new ones are written, so a frame never finds a gap.
 */
export async function writeOutput(bundle: any, output: any, outDir: string): Promise<void> {
  const { output: files } = await bundle.generate(output);
  const written = new Set<string>();
  for (const f of files as any[]) {
    if (DECLARATION.test(f.fileName)) continue;
    const file = path.join(outDir, f.fileName);
    mkdirSync(path.dirname(file), { recursive: true });
    if (f.type === 'chunk') {
      const map = f.map && output.sourcemap ? `\n//# sourceMappingURL=${path.basename(f.fileName)}.map` : '';
      writeFileSync(file, f.code + map);
      if (map) {
        writeFileSync(`${file}.map`, f.map.toString());
        written.add(`${file}.map`);
      }
    } else {
      writeFileSync(file, f.source);
    }
    written.add(file);
  }
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (!written.has(p)) rmSync(p);
    }
  };
  walk(outDir);
}

/** Explain the errors a library config without package resolution gives. */
export function rollupError(err: any): DriverError {
  const message = String(err?.message ?? err);
  const plugin = err?.plugin ? ` (in plugin \`${err.plugin}\`)` : '';
  const file = err?.id ? `\n${err.id}` : '';
  if (err?.code === 'UNRESOLVED_IMPORT' || /require is not defined|Could not resolve/.test(message)) {
    return new DriverError(
      'Rollup build failed',
      `${message}${plugin}${file}`,
      'Statecraft bundles React and other packages from node_modules. Your Rollup config needs `@rollup/plugin-node-resolve` and `@rollup/plugin-commonjs` for that.',
    );
  }
  return new DriverError(
    'Rollup build failed',
    `${message}${plugin}${file}`,
    'If a plugin in your config is only needed for the published package, add its name to `build.pluginFilter.exclude` in statecraft.yaml.',
  );
}

/** Rollup only warns about imports it cannot resolve. Statecraft needs them all. */
export function unresolvedImports(warnings: any[]): string[] {
  return warnings.filter((w) => w?.code === 'UNRESOLVED_IMPORT').map((w) => String(w.exporter ?? w.source ?? w.message));
}

export function rollupPeerFiles(peers: PeerPlan | null, outDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}

export async function buildWithRollup(input: DriverInput): Promise<DriverSuccess> {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const loaded = await loadRollup(input.configRoot);
  const user = await loadRollupConfig(input, loaded, false);
  const prepared = prepareRollup(input, user);
  rmSync(prepared.outDir, { recursive: true, force: true });

  const rollupWarnings: any[] = [];
  const userOnwarn = user.onwarn;
  let bundle: any;
  try {
    bundle = await loaded.rollup.rollup({
      ...prepared.options,
      onLog: undefined,
      onwarn: (w: any, warn: (w: any) => void) => {
        rollupWarnings.push(w);
        if (typeof userOnwarn === 'function') userOnwarn(w, warn);
      },
    });
    await writeOutput(bundle, prepared.options.output, prepared.outDir);
  } catch (err) {
    throw rollupError(err);
  } finally {
    await bundle?.close?.();
  }
  const missing = unresolvedImports(rollupWarnings);
  if (missing.length > 0) {
    throw new DriverError(
      'Rollup could not resolve some imports',
      `These imports were left out of the bundle: ${[...new Set(missing)].slice(0, 8).join(', ')}.`,
      'Statecraft bundles React and other packages from node_modules. Your Rollup config needs `@rollup/plugin-node-resolve` and `@rollup/plugin-commonjs` for that.',
    );
  }
  if (!existsSync(path.join(prepared.outDir, 'bundle.js'))) {
    throw new DriverError('Bundle output missing', `Rollup finished but did not write ${path.join(prepared.outDir, 'bundle.js')}.`);
  }

  const warnings = [...prepared.warnings];
  const cssFile = path.join(prepared.outDir, 'bundle.css');
  if (!existsSync(cssFile)) {
    warnings.push({
      code: 'no_stylesheet',
      message:
        'The bundle has no separate stylesheet. CSS that your config injects with JavaScript still works in frames. If your components need a global stylesheet, list it in `build.styles` in statecraft.yaml.',
    });
  } else if (readFileSync(cssFile, 'utf8').trim() === '') {
    rmSync(cssFile);
  }
  const notes = [
    `Used ${prepared.kept.length} plugin${prepared.kept.length === 1 ? '' : 's'} from your Rollup config: ${prepared.kept.join(', ') || 'none'}.`,
  ];
  if (prepared.dropped.length > 0) {
    notes.push(`Left out ${prepared.dropped.length} plugin${prepared.dropped.length === 1 ? '' : 's'} listed in build.pluginFilter.exclude: ${prepared.dropped.join(', ')}.`);
  }
  if (rollupWarnings.length > 0) notes.push(`Rollup reported ${rollupWarnings.length} warning${rollupWarnings.length === 1 ? '' : 's'}.`);

  return {
    ok: true,
    bundler: 'rollup',
    bundlerVersion: loaded.version,
    configFile: input.configFile ?? null,
    peers: rollupPeerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => (path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s)),
    droppedPlugins: prepared.dropped,
    notes,
    warnings,
  };
}

/** Serve frames from Rollup in watch mode. See `liveServer.ts`. */
export async function serveWithRollup(input: ServeInput): Promise<void> {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const loaded = await loadRollup(input.configRoot);
  const user = await loadRollupConfig(input, loaded, true);
  const tool = input.classScanner?.tool;
  if (tool === 'unocss' || tool === 'panda') {
    throw new DriverError(
      `\`${tool}\` is not supported with Rollup`,
      `\`build.classScanner\` is \`${tool}\`. With Rollup, Statecraft can add the frame folders only for Tailwind.`,
      'Set `build.classScanner` to `none` in statecraft.yaml. Classes typed in frames are then styled only once a build has seen them.',
    );
  }
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  const prepared = prepareRollup(input, user, frameFolders);
  rmSync(prepared.outDir, { recursive: true, force: true });

  let watcher: any = null;
  const server = createLiveServer({
    reimport: true,
    input,
    outDir: prepared.outDir,
    liveFolder,
    bundlerVersion: loaded.version,
    peers: () => rollupPeerFiles(prepared.peers, prepared.outDir),
    close: (done) => {
      Promise.resolve(watcher?.close()).then(done, done);
    },
  });
  let started = false;
  let markReady: () => void = () => {};
  let failFirstBuild: (err: unknown) => void = () => {};
  const firstBuild = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failFirstBuild = reject;
  });
  watcher = loaded.rollup.watch({
    ...prepared.options,
    onwarn: user.onwarn,
    watch: {
      ...(user.watch ?? {}),
      clearScreen: false,
      buildDelay: 0,
      skipWrite: true,
      exclude: [`${prepared.outDir}/**`, '**/node_modules/**'],
    },
  });
  let failed = false;
  watcher.on('event', async (event: any) => {
    if (event.code === 'START') failed = false;
    if (event.code === 'BUNDLE_END') {
      try {
        await writeOutput(event.result, prepared.options.output, prepared.outDir);
      } catch (err) {
        failed = true;
        await event.result?.close?.();
        if (!started) {
          await Promise.resolve(watcher?.close()).catch(() => {});
          failFirstBuild(rollupError(err));
          return;
        }
        console.error(`Statecraft: the build failed. Frames keep the last good build.\n${rollupError(err).detail}`);
        return;
      }
      await event.result?.close?.();
    }
    if (event.code === 'ERROR') {
      failed = true;
      await event.result?.close?.();
      if (!started) {
        await Promise.resolve(watcher?.close()).catch(() => {});
        failFirstBuild(rollupError(event.error));
        return;
      }
      console.error(`Statecraft: the build failed. Frames keep the last good build.\n${rollupError(event.error).detail}`);
    }
    if (event.code === 'END' && !failed) {
      started = true;
      server.built();
      markReady();
    }
  });
  await firstBuild;
  await server.listen();
}
