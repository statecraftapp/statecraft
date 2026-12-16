// Build with the repo's own tsup and tsup config.
//
// tsup has no public function to load its config without building every
// configuration in it, so Statecraft loads the file named by
// `build.bundlerConfig` with `bundle-require`, the package tsup itself uses.
// A config that exports a list needs `build.bundlerConfigIndex`. The config
// decides how code compiles: esbuild options, plugins, PostCSS and defines.
// Statecraft sets only the entries, the externals and the output: ES modules
// with shared chunks, so the bundle and `peers/` share one React.
//
// Live frames rebuild with tsup on every change. tsup's own watch mode lists
// files once at start-up and misses new ones, so Statecraft watches with the
// `chokidar` package tsup installs. For Tailwind 4, the stylesheets in
// `build.styles` are imported through a small file in the scratch folder that
// adds the frame folders as `@source` lines.
//
// The folder named by tsup's own `publicDir` option is readable but never
// copied into the bundle, as with the Vite adapter. A stylesheet can import a
// file from it by its absolute path, such as `@import url('/fonts/fonts.css')`.
// A `url(/...)` in a stylesheet stays as written.

import { esbuildAliasPlugins, resolveAliases } from '../aliases';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { peerFileStem, preludePaths, writeEntry } from '../entry';
import { toPosix } from '../frameSources';
import { createLiveServer, prepareLiveFolder } from '../liveServer';
import { ownRuntimeWarning, planPeers, REACT_SHIM_EXTERNALS, writeExplicitFacades, type PeerPlan } from '../peers';
import { pickConfig } from '../pickConfig';
import { majorOf } from '../resolvePackage';
import type { ServeInput } from '../serve';
import { DriverError, TOO_OLD_SUGGESTION, type ClassScanner, type DriverInput, type DriverSuccess, type DriverWarning } from '../types';
import { setUserPlugins, warn } from '../failure';
import { vueFlagDefaults } from '../vueFlags';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface LoadedTsup {
  build: (options: any) => Promise<void>;
  version: string;
  /** Resolve a package tsup depends on, from tsup's own folder. */
  tsupRequire: NodeRequire;
}

async function loadTsup(configRoot: string): Promise<LoadedTsup> {
  const require = createRequire(path.join(configRoot, 'package.json'));
  let pkgFile: string;
  try {
    pkgFile = require.resolve('tsup/package.json');
  } catch {
    throw new DriverError(
      'tsup is not installed',
      `Could not find the \`tsup\` package from \`${configRoot}\`.`,
      'Install your dependencies, or check `build.bundler` and `build.bundlerRoot` in statecraft.yaml.',
    );
  }
  const version = String(JSON.parse(readFileSync(pkgFile, 'utf8')).version ?? '0.0.0');
  if (majorOf(version) < 8) {
    throw new DriverError('tsup is too old', `tsup ${version} is installed. Statecraft needs tsup 8 or later.`, TOO_OLD_SUGGESTION);
  }
  const tsupRequire = createRequire(pkgFile);
  const mod = tsupRequire(tsupRequire.resolve('tsup'));
  return { build: mod.build, version, tsupRequire };
}

async function loadTsupConfig(input: DriverInput, tsup: LoadedTsup, overrides: Record<string, unknown>): Promise<any> {
  const file = input.configFile;
  if (!file) {
    throw new DriverError(
      'No bundler config',
      '`build.bundler: tsup` needs the config file to use.',
      'Set `build.bundlerConfig` in statecraft.yaml, for example `tsup.config.ts`. If the options are in package.json under `tsup`, use `package.json`.',
    );
  }
  if (!existsSync(file)) {
    throw new DriverError('Bundler config not found', `\`${file}\` does not exist. Check \`build.bundlerConfig\`.`);
  }
  let data: any;
  if (file.endsWith('.json')) {
    const json = JSON.parse(readFileSync(file, 'utf8'));
    data = path.basename(file) === 'package.json' ? (json.tsup ?? {}) : json;
  } else {
    const { bundleRequire } = tsup.tsupRequire('bundle-require');
    // By default the compiled config is written next to the config file, where
    // the daemon's watcher sees it as a source change and builds again. The
    // scratch folder is inside the repo, so the config's imports still resolve.
    mkdirSync(input.scratch, { recursive: true });
    const loaded = await bundleRequire({
      filepath: file,
      getOutputFile: (_file: string, format: string) =>
        path.join(input.scratch, `tsup.config.bundled_${Date.now()}.${format === 'esm' ? 'mjs' : 'cjs'}`),
    });
    data = loaded.mod.tsup ?? loaded.mod.default ?? loaded.mod;
  }
  // tsup calls a config function with the command-line options.
  if (typeof data === 'function') data = await data(overrides);
  return pickConfig(data ?? {}, input, (c: any, i) => `${c?.name ?? `entry ${i}`}: ${JSON.stringify(c?.entry ?? null)}`);
}

const isWithin = (p: string, dir: string) => p === dir || p.startsWith(`${dir}${path.sep}`);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pluginName = (p: any): string => String(p?.name ?? 'unnamed');

interface PreparedTsup {
  options: Record<string, any>;
  outDir: string;
  peers: PeerPlan | null;
  kept: string[];
  dropped: string[];
  warnings: DriverWarning[];
}

/**
 * Wrap each `build.styles` stylesheet so Tailwind 4 also scans the frame
 * folders. Only `build.classScanner: tailwind4` is supported here: tsup and
 * tsdown run PostCSS on each stylesheet on its own, so a Tailwind 3 `@config`
 * in a wrapper would not reach the stylesheet that holds `@tailwind`.
 */
export function frameStyleWrappers(
  styles: string[],
  frameFolders: string[],
  scratch: string,
  scanner: ClassScanner | undefined,
  label: string,
): string[] {
  if (frameFolders.length === 0 || !scanner || scanner.tool === 'none') return styles;
  if (scanner.tool !== 'tailwind4') {
    throw new DriverError(
      `\`${scanner.tool}\` is not supported with ${label}`,
      `\`build.classScanner\` is \`${scanner.tool}\`. With ${label}, Statecraft can add the frame folders only for Tailwind 4.`,
      'Set `build.classScanner` to `none` in statecraft.yaml. Classes typed in frames are then styled only once a build has seen them.',
    );
  }
  const dir = path.join(scratch, 'frame-styles');
  mkdirSync(dir, { recursive: true });
  return styles.map((style, i) => {
    if (!path.isAbsolute(style) || !existsSync(style)) return style;
    const wrapper = path.join(dir, `${i}-${path.basename(style)}`);
    const sources = frameFolders.map((f) => `@source ${JSON.stringify(toPosix(f))};`);
    writeFileSync(wrapper, [`@import ${JSON.stringify(toPosix(style))};`, ...sources, ''].join('\n'));
    return wrapper;
  });
}

/**
 * The public folder the tsup config names with `publicDir`: `true` means
 * `public`, and a string names the folder. Relative paths start from the
 * config root, as tsup runs there. `null` when the config names none.
 */
export function tsupPublicDir(user: any, configRoot: string): string | null {
  const value = user?.publicDir;
  if (value === true) return path.join(configRoot, 'public');
  if (typeof value === 'string' && value.trim()) return path.resolve(configRoot, value);
  return null;
}

/**
 * Resolve absolute paths in stylesheets the way the Vite adapter does.
 *
 * - `@import '/x.css'` reads `x.css` from the public folder, so it is
 *   bundled into the stylesheet.
 * - `url(/x.woff2)` stays as written, whether or not the file is in the
 *   public folder. The file is not copied into the bundle.
 *
 * A path that is a real file on disk, such as the absolute imports in the
 * frame style wrappers, resolves as usual. Without this plugin esbuild fails
 * with "Could not resolve" on both.
 */
export function publicFolderEsbuildPlugin(publicDir: string | null) {
  return {
    name: 'statecraft:public-folder',
    setup(build: any) {
      build.onResolve({ filter: /^\// }, (args: { path: string; kind: string }) => {
        if (args.kind !== 'import-rule' && args.kind !== 'url-token') return undefined;
        const clean = args.path.replace(/[?#].*$/, '');
        const inPublic = publicDir ? path.join(publicDir, clean) : null;
        const found = inPublic !== null && isWithin(inPublic, publicDir!) && existsSync(inPublic);
        if (args.kind === 'import-rule') return found ? { path: inPublic } : undefined;
        if (!found && existsSync(clean)) return undefined;
        return { path: args.path, external: true };
      });
    },
  };
}

export async function prepareTsup(input: DriverInput, user: any, frameFolders: string[] = []): Promise<PreparedTsup> {
  const warnings: DriverWarning[] = [];
  const written = writeEntry(input, frameStyleWrappers(input.styles, frameFolders, input.scratch, input.classScanner, 'tsup'));
  if (written.inlineFiles.size > 0) {
    throw new DriverError(
      'Inline sources are not supported with tsup',
      '`build.entrySource`, `build.frameSource` and `build.frameInstallSource` need a bundler that can resolve their imports from the repo root.',
      'Put the code in files in the repo, and use `build.entry`, `build.frame` or `build.frameInstall`.',
    );
  }
  const live = frameFolders.length > 0;
  const peers = planPeers(input.configRoot, input.scratch, { live, framework: input.framework });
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
  for (const p of user.esbuildPlugins ?? []) {
    if (!p) continue;
    if (input.pluginExclude.includes(pluginName(p))) dropped.push(pluginName(p));
    else kept.push(p);
  }
  setUserPlugins(kept.map(pluginName));
  const defines: Record<string, string> = {};
  for (const [k, v] of input.defines) defines[k] = v;

  const outDir = path.join(input.scratch, 'dist');
  const options: Record<string, any> = {
    ...user,
    config: false,
    entry,
    format: ['esm'],
    outDir,
    splitting: true,
    bundle: true,
    platform: 'browser',
    dts: false,
    experimentalDts: undefined,
    sourcemap: input.sourcemap ?? false,
    clean: true,
    watch: false,
    onSuccess: undefined,
    // Never copy the public folder into the bundle. `publicFolderEsbuildPlugin`
    // still reads it.
    publicDir: false,
    metafile: false,
    legacyOutput: false,
    shims: false,
    cjsInterop: false,
    skipNodeModulesBundle: false,
    outExtension: () => ({ js: '.js' }),
    // tsup leaves out every package in package.json's dependencies. Statecraft
    // bundles them all, except its own externals.
    external,
    noExternal: [new RegExp(`^(?!(?:${external.map(escapeRegExp).join('|')})$)`)],
    env: { ...(user.env ?? {}), NODE_ENV: 'production' },
    define: { ...vueFlagDefaults(input), ...(user.define ?? {}), ...defines },
    esbuildPlugins: [
      preludeEsbuildPlugin(written.preludeFile),
      publicFolderEsbuildPlugin(tsupPublicDir(user, input.configRoot)),
      ...esbuildAliasPlugins(resolveAliases(input)),
      ...kept,
    ],
  };
  return { options, outDir, peers, kept: kept.map(pluginName), dropped, warnings };
}

/** Keeps the prelude when the repo's package.json says `"sideEffects": false`. */
function preludeEsbuildPlugin(preludeFile: string) {
  const paths = preludePaths(preludeFile);
  return {
    name: 'statecraft:prelude',
    setup(build: any) {
      build.onResolve({ filter: /statecraft-prelude\.js$/ }, (args: { path: string; resolveDir: string }) => {
        const resolved = path.resolve(args.resolveDir, args.path);
        return paths.has(resolved) ? { path: preludeFile, sideEffects: true } : undefined;
      });
    },
  };
}

function tsupPeerFiles(peers: PeerPlan | null, outDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) out[spec] = rel;
  }
  return out;
}

/** esbuild names the stylesheet after the entry. Join any others into it. */
function collectCss(outDir: string): boolean {
  const target = path.join(outDir, 'bundle.css');
  const others = existsSync(outDir) ? readdirSync(outDir).filter((n) => n.endsWith('.css') && n !== 'bundle.css') : [];
  if (others.length === 0) return existsSync(target);
  const parts = [existsSync(target) ? readFileSync(target, 'utf8') : '', ...others.map((n) => readFileSync(path.join(outDir, n), 'utf8'))];
  writeFileSync(target, parts.filter(Boolean).join('\n'));
  return true;
}

async function runTsup(tsup: LoadedTsup, options: Record<string, any>): Promise<void> {
  try {
    await tsup.build(options);
  } catch (err) {
    const e = err as any;
    const errors: any[] = e?.errors ?? [];
    const text = errors.length
      ? errors
          .slice(0, 5)
          .map((x) => `${x.location?.file ? `${x.location.file}:${x.location.line}: ` : ''}${x.text}`)
          .join('\n')
      : String(e?.message ?? e);
    throw new DriverError(
      'tsup build failed',
      text,
      'If an esbuild plugin in your config is only needed for the published package, add its name to `build.pluginFilter.exclude` in statecraft.yaml.',
    );
  }
}

const OVERRIDES = { format: ['esm'], watch: false };

export async function buildWithTsup(input: DriverInput): Promise<DriverSuccess> {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const tsup = await loadTsup(input.configRoot);
  const user = await loadTsupConfig(input, tsup, OVERRIDES);
  const prepared = await prepareTsup(input, user);
  rmSync(prepared.outDir, { recursive: true, force: true });
  await runTsup(tsup, prepared.options);
  if (!existsSync(path.join(prepared.outDir, 'bundle.js'))) {
    throw new DriverError('Bundle output missing', `tsup finished but did not write ${path.join(prepared.outDir, 'bundle.js')}.`);
  }
  const warnings = [...prepared.warnings];
  if (!collectCss(prepared.outDir)) {
    warnings.push({
      code: 'no_stylesheet',
      message:
        'The bundle has no separate stylesheet. CSS that tsup injects with JavaScript (`injectStyle`) still works in frames. If your components need a global stylesheet, list it in `build.styles` in statecraft.yaml.',
    });
  }
  const notes = [`Used ${prepared.kept.length} esbuild plugin${prepared.kept.length === 1 ? '' : 's'} from your tsup config: ${prepared.kept.join(', ') || 'none'}.`];
  if (prepared.dropped.length > 0) {
    notes.push(`Left out ${prepared.dropped.length} plugin${prepared.dropped.length === 1 ? '' : 's'} listed in build.pluginFilter.exclude: ${prepared.dropped.join(', ')}.`);
  }
  return {
    ok: true,
    bundler: 'tsup',
    bundlerVersion: tsup.version,
    configFile: input.configFile ?? null,
    peers: tsupPeerFiles(prepared.peers, prepared.outDir),
    styles: input.styles.map((s) => (path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s)),
    droppedPlugins: prepared.dropped,
    notes,
    warnings,
  };
}

/** Serve frames from tsup, building again on each change. See `liveServer.ts`. */
export async function serveWithTsup(input: ServeInput): Promise<void> {
  process.chdir(input.configRoot);
  process.env.NODE_ENV = 'production';
  const tsup = await loadTsup(input.configRoot);
  const user = await loadTsupConfig(input, tsup, { ...OVERRIDES, watch: true });
  const { liveFolder, frameFolders } = prepareLiveFolder(input);
  const prepared = await prepareTsup(input, user, frameFolders);
  const options = { ...prepared.options, clean: false, silent: true };
  rmSync(prepared.outDir, { recursive: true, force: true });

  let watcher: any = null;
  // Posted frame code rebuilds straight away, without waiting for the watcher.
  let frameChanged = () => {};
  const server = createLiveServer({
    reimport: true,
    onFrame: () => frameChanged(),
    input,
    outDir: prepared.outDir,
    liveFolder,
    bundlerVersion: tsup.version,
    peers: () => tsupPeerFiles(prepared.peers, prepared.outDir),
    close: (done) => {
      Promise.resolve(watcher?.close()).then(done, done);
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
          await runTsup(tsup, options);
          collectCss(prepared.outDir);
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

  await runTsup(tsup, options);
  collectCss(prepared.outDir);
  server.built();

  // Generated folders inside the repo are ignored, except the folder of
  // posted frame code.
  const generated = path.join(input.configRoot, '.statecraft-');
  const ignored = (p: string) => {
    const abs = path.resolve(p);
    if (isWithin(abs, liveFolder) || liveFolder.startsWith(`${abs}${path.sep}`)) return false;
    if (/[\\/](node_modules|\.git)([\\/]|$)/.test(abs)) return true;
    return abs.startsWith(generated) || isWithin(abs, prepared.outDir);
  };
  const { watch } = tsup.tsupRequire('chokidar');
  watcher = watch([input.configRoot, ...frameFolders], { ignoreInitial: true, ignored });
  let timer: NodeJS.Timeout | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 5);
  };
  watcher.on('all', schedule);
  frameChanged = schedule;
  await server.listen();
}
