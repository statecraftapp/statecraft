// Build with the repo's own tsdown and tsdown config.
//
// tsdown deep-merges options passed to `build` into the config file, so the
// config's own entries, formats and type declarations would still build.
// Statecraft loads the file named by `build.bundlerConfig` itself, and passes
// tsdown one whole config with `config: false`. The config decides how code
// compiles: plugins, CSS (through `@tsdown/css`), aliases and defines.
// Statecraft sets only the entries, the externals and the output: ES modules
// with shared chunks, so the bundle and `peers/` share one React.
//
// tsdown needs Node 22.18 or later, which loads TypeScript config files
// natively, so the config is imported as it is.
//
// Live frames rebuild with tsdown on every change, seen by Node's own
// recursive file watcher. Rolldown's watcher sees only files already in the
// build, so it misses new frame files. For Tailwind 4, the stylesheets in
// `build.styles` are imported through a small file in the scratch folder that
// adds the frame folders as `@source` lines.

import { resolveAliases } from '../aliases';
import { existsSync, readdirSync, readFileSync, rmSync, watch as watchFiles, type FSWatcher } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { peerFileStem, preludeSideEffectsPlugin, writeEntry } from '../entry';
import { nodeImportsPlugin } from '../nodeImports';
import { packageExportsPlugin } from '../packageExports';
import { createLiveServer, prepareLiveFolder, realPath } from '../liveServer';
import { ownRuntimeWarning, planPeers, REACT_SHIM_EXTERNALS, writeExplicitFacades, type PeerPlan } from '../peers';
import { pickConfig } from '../pickConfig';
import type { ServeInput } from '../serve';
import { DriverError, type DriverInput, type DriverSuccess, type DriverWarning } from '../types';
import { setUserPlugins, warn } from '../failure';
import { frameStyleWrappers } from './tsup';
import { vueFlagDefaults } from '../vueFlags';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface LoadedTsdown {
  build: (options: any) => Promise<unknown>;
  version: string;
}

async function loadTsdown(configRoot: string): Promise<LoadedTsdown> {
  const require = createRequire(path.join(configRoot, 'package.json'));
  let pkgFile: string;
  try {
    pkgFile = require.resolve('tsdown/package.json');
  } catch {
    throw new DriverError(
      'tsdown is not installed',
      `Could not find the \`tsdown\` package from \`${configRoot}\`.`,
      'Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml.',
    );
  }
  const version = String(JSON.parse(readFileSync(pkgFile, 'utf8')).version ?? '0.0.0');
  const entry = createRequire(pkgFile).resolve('tsdown');
  const mod = await import(pathToFileURL(entry).href);
  if (typeof mod.build !== 'function') {
    throw new DriverError('This tsdown version is not supported', `tsdown ${version} has no \`build\` function.`);
  }
  return { build: mod.build, version };
}

async function loadTsdownConfig(input: DriverInput, watch: boolean): Promise<any> {
  const file = input.configFile;
  if (!file) {
    throw new DriverError(
      'No bundler config',
      '`build.bundler: tsdown` needs the config file to use.',
      'Set `build.bundlerConfig` in statecraft.yaml, for example `tsdown.config.ts`. If the options are in package.json under `tsdown`, use `package.json`.',
    );
  }
  if (!existsSync(file)) {
    throw new DriverError('Bundler config not found', `\`${file}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  let data: any;
  if (file.endsWith('.json')) {
    const json = JSON.parse(readFileSync(file, 'utf8'));
    data = path.basename(file) === 'package.json' ? (json.tsdown ?? {}) : json;
  } else {
    if (/\.[cm]?ts$/.test(file) && !process.features.typescript) {
      throw new DriverError(
        'Node is too old for tsdown',
        `Node ${process.versions.node} cannot load TypeScript files such as \`${path.basename(file)}\`. tsdown needs Node 22.18 or later.`,
        'Build with Node 22.18 or later. Set it in the `node:` block of statecraft.yaml, for example `node: { version: "22.18.0" }`.',
      );
    }
    try {
      const mod = await import(pathToFileURL(file).href);
      data = mod.default ?? mod;
    } catch (err) {
      throw new DriverError(
        'Could not load the tsdown config',
        `${(err as Error)?.message ?? err}`,
        'Node loads the config by removing its types. A config that uses TypeScript-only syntax, such as `enum`, cannot be loaded this way.',
      );
    }
  }
  // tsdown calls a config function with the command-line options.
  if (typeof data === 'function') data = await data({}, { ci: false, watch });
  return pickConfig(data ?? {}, input, (c: any, i) => `${c?.name ?? `config ${i}`}: ${JSON.stringify(c?.entry ?? null)}`);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pluginName = (p: any): string => String(p?.name ?? 'unnamed');

/** tsdown accepts nested lists of plugins, promises and empty values. */
export async function flattenPlugins(option: any): Promise<any[]> {
  const value = await option;
  if (!value) return [];
  if (Array.isArray(value)) return (await Promise.all(value.map(flattenPlugins))).flat();
  return [value];
}

interface PreparedTsdown {
  options: Record<string, any>;
  outDir: string;
  peers: PeerPlan | null;
  kept: string[];
  dropped: string[];
  warnings: DriverWarning[];
}

/**
 * A warning naming the `hooks` from the tsdown config, which Statecraft does
 * not run. Hooks are for the published package. They can need files that the
 * `copy` step makes, and Statecraft leaves that step out too.
 */
export function hooksWarning(hooks: unknown): DriverWarning | null {
  if (!hooks) return null;
  const names = typeof hooks === 'object' ? Object.keys(hooks) : [];
  if (typeof hooks !== 'function' && names.length === 0) return null;
  const which = names.length > 0 ? names.map((n) => `\`${n}\``).join(', ') : 'the `hooks` function';
  return {
    code: 'tsdown_hooks_not_run',
    message:
      `Statecraft did not run these hooks from your tsdown config: ${which}. ` +
      'Hooks are for the published package. They can need files from the `copy` step, which Statecraft also leaves out.',
  };
}

export async function prepareTsdown(input: DriverInput, user: any, frameFolders: string[] = []): Promise<PreparedTsdown> {
  const warnings: DriverWarning[] = [];
  const written = writeEntry(input, frameStyleWrappers(input.styles, frameFolders, input.scratch, input.classScanner, 'tsdown'));
  const live = frameFolders.length > 0;
  const peers = planPeers(input.configRoot, input.scratch, { live, framework: input.framework });
  // Rolldown cannot list the names of a CommonJS package through `export *`.
  if (peers) await writeExplicitFacades(peers, input.configRoot);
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

  const entry: Record<string, string> = { bundle: written.entryFile, 'statecraft-prelude': written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entry[`peers/${peerFileStem(spec)}`] = file;

  const kept: any[] = [];
  const dropped: string[] = [];
  for (const p of await flattenPlugins(user.plugins)) {
    if (input.pluginExclude.includes(pluginName(p))) dropped.push(pluginName(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName));

  // Relative imports in inline sources from the manifest resolve against the
  // repo root, as if the file were there.
  const inlineFiles = written.inlineFiles;
  const inlineSources = {
    name: 'statecraft:inline-sources',
    resolveId(source: string, importer: string | undefined) {
      if (!importer || !inlineFiles.has(importer) || !source.startsWith('.')) return null;
      return (this as any).resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
    },
  };

  const defines: Record<string, string> = {};
  for (const [k, v] of input.defines) defines[k] = v;

  const userOutput = user.outputOptions;
  const outDir = path.join(input.scratch, 'dist');
  const {
    workspace: _workspace,
    external: _external,
    noExternal: _noExternal,
    format: _format,
    hooks,
    ...rest
  } = user;
  const hooksLeftOut = hooksWarning(hooks);
  if (hooksLeftOut) warn(hooksLeftOut);
  const options: Record<string, any> = {
    ...rest,
    config: false,
    cwd: input.configRoot,
    alias: { ...(rest.alias ?? {}), ...Object.fromEntries(resolveAliases(input).map((a) => [a.name, a.target])) },
    entry,
    format: 'esm',
    platform: 'browser',
    outDir,
    unbundle: false,
    dts: false,
    unused: false,
    publint: false,
    attw: false,
    exports: false,
    report: false,
    exe: false,
    devtools: false,
    copy: undefined,
    hooks: undefined,
    onSuccess: undefined,
    watch: false,
    clean: true,
    hash: false,
    fixedExtension: false,
    outExtensions: () => ({ js: '.js' }),
    sourcemap: input.sourcemap ?? false,
    // tsdown leaves out every package in package.json's dependencies and
    // peerDependencies. Statecraft bundles them all, except its own externals.
    deps: {
      neverBundle: external,
      alwaysBundle: [new RegExp(`^(?!(?:${external.map(escapeRegExp).join('|')})$)`)],
    },
    env: { ...(user.env ?? {}), NODE_ENV: 'production' },
    define: { ...vueFlagDefaults(input), ...(user.define ?? {}), ...defines },
    // One stylesheet, as a file, named for the bundle.
    css: user.css === false ? false : { ...(user.css ?? {}), fileName: 'bundle.css', splitting: false, inject: false },
    plugins: [nodeImportsPlugin(input.scratch, input.repoRoot),
      packageExportsPlugin(input.scratch, input.repoRoot, written.entryFile), preludeSideEffectsPlugin(written.preludeFile), inlineSources, ...kept],
    outputOptions: async (opts: any, format: string, context: any) => {
      const base =
        typeof userOutput === 'function'
          ? ((await userOutput(opts, format, context)) ?? opts)
          : { ...opts, ...(userOutput ?? {}) };
      return {
        ...base,
        entryFileNames: '[name].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: (asset: any) => {
          const names: string[] = asset?.names ?? (asset?.name ? [asset.name] : []);
          return names.includes('bundle.css') ? 'bundle.css' : 'assets/[name]-[hash][extname]';
        },
      };
    },
  };
  return { options, outDir, peers, kept: kept.map(pluginName), dropped, warnings };
}

function peerFiles(peers: PeerPlan | null, outDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}

/**
 * The error for a failed tsdown build. It names a plugin, and suggests
 * leaving it out, only when the error names a plugin from the user's config.
 * An error from a config hook, or from tsdown itself, names no plugin.
 */
export function tsdownFailure(err: unknown, userPlugins: string[]): DriverError {
  const e = err as any;
  const errors: any[] = Array.isArray(e?.errors) ? e.errors : [];
  const text = errors.length ? errors.slice(0, 5).map((x) => String(x?.message ?? x)).join('\n\n') : String(e?.message ?? e);
  // Rolldown names the plugin in `errors[].plugin`. Other errors name it in the message.
  const tagged = [...String(e?.message ?? '').matchAll(/\[plugin ([^\]\s]+)\]/g)].map((m) => m[1]);
  const named = [e?.plugin, ...errors.map((x) => x?.plugin), ...tagged];
  const plugin = named.find((n): n is string => typeof n === 'string' && userPlugins.includes(n));
  if (!plugin) return new DriverError('tsdown build failed', text);
  return new DriverError(
    `The \`${plugin}\` plugin failed`,
    text,
    `If this plugin is only needed for the published package, add \`${plugin}\` to \`build.pluginFilter.exclude\` in statecraft.yaml.`,
  );
}

async function runTsdown(tsdown: LoadedTsdown, options: Record<string, any>, userPlugins: string[]): Promise<void> {
  try {
    await tsdown.build(options);
  } catch (err) {
    throw tsdownFailure(err, userPlugins);
  }
}

export async function buildWithTsdown(input: DriverInput): Promise<DriverSuccess> {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const tsdown = await loadTsdown(input.configRoot);
  const user = await loadTsdownConfig(input, false);
  const prepared = await prepareTsdown(input, user);
  rmSync(prepared.outDir, { recursive: true, force: true });
  await runTsdown(tsdown, { ...prepared.options, logLevel: 'warn' }, prepared.kept);
  if (!existsSync(path.join(prepared.outDir, 'bundle.js'))) {
    throw new DriverError('Bundle output missing', `tsdown finished but did not write ${path.join(prepared.outDir, 'bundle.js')}.`);
  }
  const warnings = [...prepared.warnings];
  if (!existsSync(path.join(prepared.outDir, 'bundle.css')) && input.styles.length > 0) {
    warnings.push({
      code: 'no_stylesheet',
      message:
        'The bundle has no stylesheet, although `build.styles` lists one. tsdown handles CSS only with the `@tsdown/css` package installed, and leaves it out when the config sets `css: false`.',
    });
  }
  const notes = [`Used ${prepared.kept.length} plugin${prepared.kept.length === 1 ? '' : 's'} from your tsdown config: ${prepared.kept.join(', ') || 'none'}.`];
  if (prepared.dropped.length > 0) {
    notes.push(`Left out ${prepared.dropped.length} plugin${prepared.dropped.length === 1 ? '' : 's'} listed in build.pluginFilter.exclude: ${prepared.dropped.join(', ')}.`);
  }
  return {
    ok: true,
    bundler: 'tsdown',
    bundlerVersion: tsdown.version,
    configFile: input.configFile ?? null,
    peers: peerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => (path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s)),
    droppedPlugins: prepared.dropped,
    notes,
    warnings,
  };
}

const isWithin = (p: string, dir: string) => p === dir || p.startsWith(`${dir}${path.sep}`);

/** Serve frames from tsdown, building again on each change. See `liveServer.ts`. */
export async function serveWithTsdown(input: ServeInput): Promise<void> {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const tsdown = await loadTsdown(input.configRoot);
  const user = await loadTsdownConfig(input, true);
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  const prepared = await prepareTsdown(input, user, frameFolders);
  const options = { ...prepared.options, clean: false, logLevel: 'error' };
  rmSync(prepared.outDir, { recursive: true, force: true });

  const watchers: FSWatcher[] = [];
  // Posted frame code rebuilds straight away, without waiting for the watcher.
  let frameChanged = () => {};
  const server = createLiveServer({
    reimport: true,
    onFrame: () => frameChanged(),
    input,
    outDir: prepared.outDir,
    liveFolder,
    bundlerVersion: tsdown.version,
    peers: () => peerFiles(prepared.peers, prepared.outDir),
    close: (done) => {
      for (const w of watchers) w.close();
      done();
    },
  });

  // One build at a time. Changes during a build start one more after it.
  let running: Promise<void> | null = null;
  let again = false;
  const rebuild = async (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await runTsdown(tsdown, options, prepared.kept);
          server.built();
        } catch (err) {
          console.error(`Statecraft: the build failed. Frames keep the last good build.\n${(err as DriverError).detail ?? err}`);
        }
      } while (again);
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  };

  await runTsdown(tsdown, options, prepared.kept);
  server.built();

  // Generated folders inside the repo are ignored, except the folder of
  // posted frame code.
  const root = realPath(input.configRoot);
  const live = realPath(liveFolder);
  const out = realPath(prepared.outDir);
  const generated = path.join(root, '.statecraft-');
  const ignored = (abs: string) => {
    if (isWithin(abs, live)) return false;
    if (/[\\/](node_modules|\.git)([\\/]|$)/.test(abs)) return true;
    return abs.startsWith(generated) || isWithin(abs, out);
  };
  let timer: NodeJS.Timeout | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 5);
  };
  frameChanged = schedule;
  const changed = (dir: string) => (_event: string, name: string | Buffer | null) => {
    if (name && ignored(path.join(dir, name.toString()))) return;
    schedule();
  };
  // On Linux, a recursive watch visits every folder below it, so
  // `node_modules` is kept out by watching each top-level folder on its own.
  // A top-level folder added later is not watched until the server restarts.
  const dirs = new Set<string>(frameFolders.map(realPath));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    if (entry.isDirectory() && !ignored(abs) && !isWithin(live, abs)) dirs.add(abs);
    else if (entry.isDirectory() && isWithin(live, abs)) dirs.add(live);
  }
  watchers.push(watchFiles(root, changed(root)));
  for (const dir of dirs) {
    if (existsSync(dir)) watchers.push(watchFiles(dir, { recursive: true }, changed(dir)));
  }
  await server.listen();
}
