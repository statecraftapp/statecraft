// Build with the user's own Vite and Vite config.
//
// The user's config decides how code compiles: plugins, aliases, CSS, defines
// and env. Statecraft decides only what comes out: one ES module library entry,
// the peer facades, one stylesheet and relative chunk URLs.

import { resolveAliases, viteAliases } from '../aliases';
import { pickConfigKey } from '../pickConfig';
import { externalsError } from '../repoExternals';
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { peerFileStem, preludeSideEffectsPlugin, writeEntry } from '../entry';
import { nodeImportsPlugin } from '../nodeImports';
import { packageExportsPlugin } from '../packageExports';
import { ownRuntimeWarning, peerFacadePlugin, planPeers, REACT_SHIM_EXTERNALS } from '../peers';
import { importFromRepo, majorOf } from '../resolvePackage';
import { excludedPluginSettings, excludedSettingsPlugin, isExcluded } from '../excludedSettings';
import { DriverError, TOO_OLD_SUGGESTION, type DriverInput, type DriverSuccess, type DriverWarning } from '../types';
import { firstErrorLine, setUserPlugins, warn } from '../failure';

/* eslint-disable @typescript-eslint/no-explicit-any */
export type ViteModule = {
  version: string;
  build: (config: any) => Promise<unknown>;
  createServer: (config: any) => Promise<any>;
  loadConfigFromFile: (
    env: { command: 'build' | 'serve'; mode: string; isSsrBuild?: boolean; isPreview?: boolean },
    configFile?: string,
    configRoot?: string,
  ) => Promise<{ path: string; config: any } | null>;
};

/**
 * The error for a build that did not write `bundle.js`. It lists what the build
 * wrote instead. A framework that builds several environments, such as
 * TanStack Start, writes the app to a folder of its own, such as `client/`.
 */
export function missingBundle(outDir: string): DriverError {
  const written: string[] = [];
  const walk = (dir: string) => {
    for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'assets') walk(full);
      } else if (/\.(m?js|css)$/.test(entry.name)) {
        written.push(path.relative(outDir, full));
      }
    }
  };
  walk(outDir);
  const list = written.length > 0 ? `It wrote:\n${written.slice(0, 10).join('\n')}` : 'It wrote no JavaScript or CSS files.';
  const nested = written.some((f) => f.includes(path.sep));
  return new DriverError(
    'Bundle output missing',
    `Vite finished but did not write ${path.join(outDir, 'bundle.js')}. ${list}`,
    nested
      ? 'A plugin in your Vite config sent the build to a folder of its own. This happens with frameworks that build the whole app for several environments, such as TanStack Start. Statecraft cannot build these yet.'
      : undefined,
  );
}

/**
 * The user's Vite config, loaded by Vite. Vite bundles the config file with
 * plugins of its own, such as `externalize-deps`, before running it. An error
 * there comes from the config or the packages it imports, not from a plugin
 * the config lists.
 */
export async function loadViteConfig(vite: ViteModule, input: DriverInput): Promise<{ path: string; config: any } | null> {
  try {
    return await vite.loadConfigFromFile(
      { command: 'build', mode: 'production', isSsrBuild: false, isPreview: false },
      input.configFile ?? undefined,
      input.configRoot,
    );
  } catch (err) {
    console.error((err as Error)?.stack ?? String(err));
    throw new DriverError(
      'Your Vite config could not load',
      firstErrorLine(err),
      'Vite runs the config file before the build starts. Check that the packages it imports are installed and built. The build log has the whole error.',
    );
  }
}

/** The option names in a Rollup or Rolldown `output`, which may be a list. */
export function outputKeys(output: unknown): string[] {
  const list = Array.isArray(output) ? output : output && typeof output === 'object' ? [output] : [];
  return [...new Set(list.flatMap((o) => (o && typeof o === 'object' ? Object.keys(o) : [])))].sort();
}

export async function flattenPlugins(list: unknown): Promise<any[]> {
  const out: any[] = [];
  const visit = async (p: unknown): Promise<void> => {
    const v = await p;
    if (!v) return;
    if (Array.isArray(v)) {
      for (const item of v) await visit(item);
      return;
    }
    out.push(tagHookErrors(v));
  };
  await visit(list);
  return out;
}

/**
 * Hooks that Vite runs without adding the plugin's name to an error. Rolldown
 * names the plugin for build hooks such as `transform`, but not for these.
 */
const UNNAMED_HOOKS = ['config', 'configResolved', 'configEnvironment', 'configureServer', 'buildStart'];

/**
 * The plugin, with an error thrown by one of `UNNAMED_HOOKS` carrying the
 * plugin's name, so the "plugin failed" message can name it.
 */
export function tagHookErrors<T>(plugin: T): T {
  const p = plugin as Record<string, any>;
  const name = p && typeof p === 'object' ? p.name : undefined;
  if (typeof name !== 'string') return plugin;
  for (const hook of UNNAMED_HOOKS) {
    const value = p[hook];
    const fn = typeof value === 'function' ? value : typeof value?.handler === 'function' ? value.handler : null;
    // A plugin object reused across rebuilds is wrapped once.
    if (!fn || fn[TAGGED]) continue;
    const wrapped = async function (this: unknown, ...args: unknown[]) {
      try {
        return await fn.apply(this, args);
      } catch (err) {
        if (err && typeof err === 'object' && !(err as { plugin?: unknown }).plugin) {
          (err as { plugin?: string }).plugin = name;
        }
        throw err;
      }
    };
    (wrapped as any)[TAGGED] = true;
    try {
      p[hook] = typeof value === 'function' ? wrapped : { ...value, handler: wrapped };
    } catch {
      // A frozen plugin, or a hook with only a getter, keeps its own hook.
    }
  }
  return plugin;
}

const TAGGED = Symbol('statecraft:tagged-hook');

/**
 * A Vite config another tool has already created, such as Nuxt's client
 * config (see `nuxt.ts`), with the copy of Vite that tool uses.
 */
export interface PreloadedViteConfig {
  vite: ViteModule;
  version: string;
  config: Record<string, any>;
  file: string | null;
  /** Shown in the build log in place of "Vite". */
  label: string;
  /** Plugins the tool adds that do not apply to a design system, with the reason, for the build log. */
  leaveOut?: { name: string; reason: string }[];
  bundler: DriverSuccess['bundler'];
  notes: string[];
}

export async function buildWithVite(input: DriverInput, preloaded?: PreloadedViteConfig): Promise<DriverSuccess> {
  const loadedVite = preloaded
    ? { mod: preloaded.vite, version: preloaded.vite.version }
    : await importFromRepo<ViteModule>('vite', input.configRoot);
  if (!loadedVite) {
    throw new DriverError(
      'Vite is not installed',
      `Could not find the \`vite\` package from \`${input.configRoot}\`.`,
      'Install your dependencies, or set `build.bundler` in statecraft.yaml.',
    );
  }
  const vite = loadedVite.mod;
  const version = vite.version ?? loadedVite.version;
  // For a tool such as Nuxt, its own version and the Vite version it uses.
  const reportedVersion = preloaded ? `${preloaded.version} (Vite ${version})` : version;
  const major = majorOf(version);
  if (major < 4) {
    throw new DriverError('Vite is too old', `Vite ${version} is installed. Statecraft needs Vite 4 or later.`, TOO_OLD_SUGGESTION);
  }
  const usesRolldown = major >= 8;
  const bundlerOptionsKey = usesRolldown ? 'rolldownOptions' : 'rollupOptions';

  process.env.NODE_ENV = 'production';
  // With no `build.bundlerConfig`, Vite looks for its own config file.
  const loaded = preloaded
    ? { path: preloaded.file ?? path.join(input.configRoot, 'vite.config'), config: preloaded.config }
    : await loadViteConfig(vite, input);
  const user: Record<string, any> =
    typeof input.configIndex === 'string' ? (pickConfigKey(loaded?.config, input.configIndex) as Record<string, any>) : (loaded?.config ?? {});
  const configDir = preloaded ? input.configRoot : loaded ? path.dirname(loaded.path) : input.configRoot;
  const root = user.root ? path.resolve(configDir, user.root) : configDir;

  const warnings: DriverWarning[] = [];
  const dropped: string[] = [];
  const excluded = (name: unknown) => isExcluded(input.pluginExclude, name);
  const leftOut: string[] = [];
  const userPlugins = (await flattenPlugins(user.plugins)).filter((p) => {
    const own = preloaded?.leaveOut?.find((l) => l.name === p?.name);
    if (own) {
      leftOut.push(`Left out ${preloaded?.label}'s \`${own.name}\` plugin: ${own.reason}`);
      return false;
    }
    if (!excluded(p?.name)) return true;
    dropped.push(String(p.name));
    return false;
  });
  setUserPlugins(userPlugins.map((p) => String(p?.name ?? 'unnamed')));

  // Settings the excluded plugins add, such as the JSX runtime.
  const keptSettings = excludedPluginSettings(input, dropped.length > 0, !!preloaded, 'build');
  if (keptSettings) {
    leftOut.push(keptSettings.note);
    if (keptSettings.settings === null) {
      warn({ code: 'excluded_plugin_settings_unreadable', message: keptSettings.note });
    }
  }

  const styles = input.styles;
  const written = writeEntry(input, styles);

  const peers = planPeers(input.configRoot, input.scratch, { framework: input.framework });
  const ownPeers = peers !== null && peers.facades.size > 0;
  const external = [
    ...new Set([
      ...input.externals,
      ...(input.framework === 'react' ? REACT_SHIM_EXTERNALS : []),
      ...(ownPeers ? [] : input.fallbackExternals),
    ]),
  ];
  const runtimeWarning = ownRuntimeWarning(peers);
  if (runtimeWarning) warn(runtimeWarning);

  const outDir = path.join(input.scratch, 'dist');
  rmSync(outDir, { recursive: true, force: true });

  // The prelude is an entry of its own, so `bundle.js` imports its chunk first.
  const entries: Record<string, string> = { bundle: written.entryFile, 'statecraft-prelude': written.preludeFile };
  for (const [spec, file] of peers?.facades ?? []) entries[`peers/${peerFileStem(spec)}`] = file;

  const defines: Record<string, string> = {};
  for (const [k, v] of input.defines) defines[k] = v;

  // Keep the user's own Rollup or Rolldown options, such as plugins, and
  // replace everything that decides the output files. The repo's `output`
  // (chunk groups, `manualChunks`, output plugins) is written for the whole
  // app, and some of it cannot be combined with Statecraft's entries.
  const { rollupOptions: userRollup, rolldownOptions: userRolldown, ...userBuild } = (user.build ?? {}) as Record<string, any>;
  const userBundler: Record<string, any> = { ...(userRollup ?? {}), ...(userRolldown ?? {}) };
  const droppedOutput = outputKeys(userBundler.output);
  delete userBundler.input;
  delete userBundler.output;
  const bundlerOptions = {
    ...userBundler,
    // Entries are set here, not through `build.lib`. Library mode inlines every
    // font and image into the CSS and JavaScript as a data URL, whatever its size.
    input: entries,
    external,
    preserveEntrySignatures: 'strict',
    output: {
      format: 'es',
      entryFileNames: '[name].js',
      chunkFileNames: 'assets/[name]-[hash].js',
      assetFileNames: (info: { name?: string; names?: string[] }) => {
        const name = info.names?.[0] ?? info.name ?? '';
        return name.endsWith('.css') ? 'bundle.css' : 'assets/[name]-[hash][extname]';
      },
    },
  };

  const buildOptions: Record<string, any> = {
    lib: false,
    outDir,
    emptyOutDir: true,
    cssCodeSplit: false,
    // The polyfill is for HTML pages. The canvas loads the entries itself.
    modulePreload: { polyfill: false },
    copyPublicDir: false,
    manifest: false,
    ssrManifest: false,
    // Vite 8: chunks import each other through names that only an import map
    // resolves. The canvas loads the bundle without that map.
    chunkImportMap: false,
    ssr: false,
    watch: null,
    write: true,
    reportCompressedSize: false,
    sourcemap: input.sourcemap ?? false,
    [bundlerOptionsKey]: bundlerOptions,
  };
  if (input.framework === 'vue') {
    buildOptions.commonjsOptions = { ...(buildOptions.commonjsOptions ?? {}), esmExternals: true };
  }

  // A fresh copy each time. Some plugins add their own entries by changing
  // `input` in place, such as a theme plugin adding a stylesheet. A copy keeps
  // that change out of the settings the lock puts back.
  const ownBuildOptions = (): Record<string, any> => ({
    ...buildOptions,
    [bundlerOptionsKey]: { ...bundlerOptions, input: { ...entries }, output: { ...bundlerOptions.output } },
  });

  const inlineFiles = written.inlineFiles;
  const inlineResolver = {
    name: 'statecraft:inline-sources',
    enforce: 'pre' as const,
    async resolveId(this: any, source: string, importer?: string) {
      if (!importer || !inlineFiles.has(importer) || !source.startsWith('.')) return null;
      return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
    },
  };

  const lock = lockOutput(ownBuildOptions, usesRolldown);

  const { plugins: _plugins, build: _build, server: _server, preview: _preview, test: _test, ...rest } = user;
  const finalConfig: Record<string, any> = {
    ...rest,
    configFile: false,
    envFile: user.envFile,
    root,
    mode: 'production',
    base: './',
    // `publicDir` stays on so a stylesheet can import a public file, such as
    // `@import url('/fonts/fonts.css')`. `copyPublicDir: false` in the build
    // options keeps the folder out of the bundle.
    clearScreen: false,
    logLevel: 'info',
    plugins: [
      nodeImportsPlugin(input.scratch, input.repoRoot),
      packageExportsPlugin(input.scratch, input.repoRoot, written.entryFile),
      ...excludedSettingsPlugin(keptSettings),
      preludeSideEffectsPlugin(written.preludeFile),
      inlineResolver,
      ...(peers ? [peerFacadePlugin(peers, input.configRoot)] : []),
      ...userPlugins,
      lock,
    ],
    define: { ...(user.define ?? {}), 'process.env.NODE_ENV': '"production"', ...defines },
    resolve: {
      ...(user.resolve ?? {}),
      alias: viteAliases(resolveAliases(input), user.resolve?.alias),
      dedupe: [...new Set([...(user.resolve?.dedupe ?? []), ...(ownPeers ? (input.framework === 'vue' ? ['vue'] : ['react', 'react-dom']) : [])])],
    },
    worker: {
      ...(user.worker ?? {}),
      format: 'es',
      [bundlerOptionsKey]: {
        output: {
          entryFileNames: 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
        },
      },
    },
    build: { ...userBuild, ...ownBuildOptions() },
  };

  try {
    await vite.build(finalConfig);
  } catch (err) {
    const external = externalsError(String((err as Error)?.message ?? err), userRollup?.external ?? userRolldown?.external, true);
    if (external) throw external;
    throw err;
  }

  normaliseCssName(outDir);
  if (!existsSync(path.join(outDir, 'bundle.js'))) {
    throw missingBundle(outDir);
  }

  const notes: string[] = [...(preloaded?.notes ?? []), ...leftOut];
  const kept = userPlugins.map((p) => String(p?.name ?? 'unnamed'));
  notes.push(`Used ${kept.length} plugin${kept.length === 1 ? '' : 's'} from your ${preloaded?.label ?? 'Vite'} config: ${kept.join(', ') || 'none'}.`);
  if (droppedOutput.length > 0) {
    notes.push(`Left out your config's output settings, because Statecraft decides the output files: ${droppedOutput.join(', ')}.`);
  }
  if (dropped.length > 0) {
    notes.push(`Left out ${dropped.length} plugin${dropped.length === 1 ? '' : 's'} listed in build.pluginFilter.exclude: ${dropped.join(', ')}.`);
  }
  if (!existsSync(path.join(outDir, 'bundle.css'))) {
    warnings.push({
      code: 'no_stylesheet',
      message:
        'The bundle has no CSS. If your app imports a global stylesheet in its entry file, list it in `build.styles` in statecraft.yaml.',
    });
  }

  const peerFiles: Record<string, string> = {};
  for (const spec of peers?.facades.keys() ?? []) {
    const rel = `peers/${peerFileStem(spec)}.js`;
    if (existsSync(path.join(outDir, rel))) peerFiles[spec] = rel;
  }

  return {
    ok: true,
    bundler: preloaded?.bundler ?? 'vite',
    bundlerVersion: reportedVersion,
    configFile: preloaded ? preloaded.file : (loaded?.path ?? null),
    peers: peerFiles,
    styles: styles.map((s) => (path.isAbsolute(s) ? path.relative(input.repoRoot, s) : s)),
    droppedPlugins: dropped,
    notes,
    warnings,
  };
}

/** Vite before 6 names the library stylesheet `style.css`. */
function normaliseCssName(outDir: string): void {
  const target = path.join(outDir, 'bundle.css');
  if (existsSync(target)) return;
  const css: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.css')) css.push(p);
    }
  };
  walk(outDir);
  if (css.length === 1) renameSync(css[0], target);
}

/**
 * A plugin that runs after every other plugin's `config` hook and puts
 * Statecraft's output settings back. Framework plugins (React Router, PWA,
 * multi-page) rewrite `build` to suit an app. `own` returns a fresh copy each
 * time, so a plugin that changed the settings in place does not change what
 * is put back.
 */
export function lockOutput(own: () => Record<string, any>, usesRolldown: boolean) {
  const key = usesRolldown ? 'rolldownOptions' : 'rollupOptions';
  const otherKey = usesRolldown ? 'rollupOptions' : 'rolldownOptions';
  const lock = (build: Record<string, any> | undefined): Record<string, any> => {
    const mine = own();
    const locked = { ...(build ?? {}), ...mine, [key]: lockedBundlerOptions(build, mine[key] ?? {}, key, otherKey) };
    delete locked[otherKey];
    return locked;
  };
  return {
    name: 'statecraft:lock-output',
    enforce: 'post' as const,
    config(config: Record<string, any>) {
      config.base = './';
      config.build = lock(config.build);
    },
    // Vite 6 and later. Frameworks such as TanStack Start give the `client`
    // environment build settings of its own, which win over `build`.
    // `vite.build()` builds only that environment.
    configEnvironment(name: string, config: Record<string, any>) {
      if (name !== 'client') return;
      config.build = lock(config.build);
    },
  };
}

/** The Rollup or Rolldown options that decide the output files. Statecraft sets these. */
const OWN_BUNDLER_KEYS = ['input', 'output', 'external', 'preserveEntrySignatures'] as const;

/**
 * The bundler options other plugins set, under either name, with
 * Statecraft's output settings put back.
 *
 * Plugins add build steps here from their `config` hook. On Vite 8,
 * `vite-plugin-node-polyfills` sets `build.rollupOptions.transform.inject` so
 * that a bare `global`, `process` or `Buffer` imports its shim. Replacing the
 * whole object dropped that, and a frame then failed with "global is not
 * defined".
 */
function lockedBundlerOptions(
  build: Record<string, any> | undefined,
  mine: Record<string, any>,
  key: string,
  otherKey: string,
): Record<string, any> {
  const merged = mergePlain(build?.[otherKey] ?? {}, build?.[key] ?? {});
  for (const k of OWN_BUNDLER_KEYS) {
    if (k in mine) merged[k] = mine[k];
    else delete merged[k];
  }
  return merged;
}

const isPlainObject = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

/** Merge `b` into a copy of `a`: objects key by key, lists joined without repeats. */
function mergePlain(a: Record<string, any>, b: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    if (isPlainObject(prev) && isPlainObject(v)) out[k] = mergePlain(prev, v);
    else if (Array.isArray(prev) && Array.isArray(v)) out[k] = [...new Set([...prev, ...v])];
    else out[k] = v;
  }
  return out;
}
