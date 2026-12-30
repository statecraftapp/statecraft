// Serve the design system and its frames from the repo's own Vite dev server.
//
// The daemon starts this for a design system on a machine that has the repo.
// Frames then load the components, the repo's React and the repo's CSS from
// this server, and Vite's hot updates keep them current as you edit:
//
// - Component code in the repo: Vite's own hot updates.
// - Frame files: CSS tools that find classes by scanning files are pointed at
//   the frame folders, so a class a frame starts using gets CSS straight away.
// - Frames being edited: each frame posts its code to `/__statecraft/frame`
//   as it changes. The server writes it to a folder of its own that the CSS
//   tools also scan. This skips the round trip through sync, so a new class
//   is styled about as fast as the markup appears.
//
// The server listens on 127.0.0.1 only. When it is ready, the driver prints
// one line, `STATECRAFT_SERVE_READY <json>`, with the URLs the canvas needs.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { addFrameSources, checkClassScanner, prepareFrameSources, toPosix, type FrameSourcesContext } from './frameSources';
import { resolveAliases, viteAliases } from './aliases';
import { pickConfigKey } from './pickConfig';
import { freePort } from './freePort';
import path from 'node:path';
import { writeEntry } from './entry';
import { flattenPlugins, type PreloadedViteConfig, type ViteModule } from './adapters/vite';
import { devPeerFacadePlugin, planPeers } from './peers';
import { importFromRepo, majorOf } from './resolvePackage';
import { excludedPluginSettings, excludedSettingsPlugin, isExcluded } from './excludedSettings';
import { setUserPlugins, takeWarnings, userPluginNames, warn } from './failure';
import { DriverError, TOO_OLD_SUGGESTION, type DriverInput, type DriverWarning } from './types';
import { loadsUnocssStylesheet, noUnocssStylesheet, readSmall, unocssContext, unocssFrames, type UnocssFrames } from './unocssFrames';
import { pandaFramesCss, startPandaFrames } from './pandaFrames';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const SERVE_READY_PREFIX = 'STATECRAFT_SERVE_READY ';
export const SERVE_WARNING_PREFIX = 'STATECRAFT_SERVE_WARNING ';

let onServeReadyWarnings: (() => DriverWarning[]) | null = null;

/** Register extra startup warnings (command-line reads, initial repo writes) to flush with `STATECRAFT_SERVE_READY`. */
export function registerServeReadyHook(hook: () => DriverWarning[]): void {
  onServeReadyWarnings = hook;
}

/** Emit `STATECRAFT_SERVE_READY` with collected warnings and active user plugin names attached. */
export function emitServeReady(ready: ServeReady): void {
  const plugins = ready.plugins ?? userPluginNames();
  const warnings = [...takeWarnings(), ...(onServeReadyWarnings ? onServeReadyWarnings() : []), ...(ready.warnings ?? [])];
  const payload: ServeReady = {
    ...ready,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(plugins ? { plugins } : {}),
  };
  process.stdout.write(`\n${SERVE_READY_PREFIX}${JSON.stringify(payload)}\n`);
}

/** Largest frame the `/__statecraft/frame` endpoint accepts. */
const MAX_FRAME_BYTES = 1_000_000;
/** Posted frames kept on disk. Each open frame posts under its own id, so on a
 * long-running server the oldest are removed past this number. */
const MAX_LIVE_FRAMES = 300;

export interface ServeInput extends DriverInput {
  /** Folders that hold this design system's frame files. */
  frameFolders: string[];
  /** Port to listen on. 0 picks a free one. */
  port?: number;
  /** Backend id of the design system, so the canvas can check it reached the right server. */
  designSystemId: string;
  /** Path the server is reached under, such as `/dev/<id>/` behind a team
   * server's proxy. Defaults to `/`. Every path in `ServeReady` includes it. */
  base?: string;
}

export interface ServeReady {
  /** Origin of the dev server, such as `http://127.0.0.1:51234`. */
  origin: string;
  bundlerVersion: string;
  /** Path of the module that exports the scope names and `frameComponent`. */
  entry: string;
  /** Specifier to the path of its module on the dev server. */
  peers: Record<string, string>;
  /** Paths of scripts a frame must run before anything else, in order. */
  preambles: string[];
  /** Non-fatal findings collected during server startup. */
  warnings?: DriverWarning[];
  /** Names of plugins from the repo's config that the dev server runs. */
  plugins?: string[];
}

/**
 * Point CSS tools that scan files for class names at the frame folders. It
 * must run before the tool's own plugin, so it goes first in the plugin list.
 */
/**
 * The URL prefix Vite gives files in `scratch` when the folder is inside
 * `root`, and the `/@fs/` prefix for the same folder. `null` when the folder is
 * outside `root`, where Vite already uses `/@fs/`.
 */
export function ownScratchUrl(root: string, scratch: string, base: string): { plain: string; fs: string } | null {
  const dir = realPath(scratch);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { plain: `${base}${toPosix(rel)}/`, fs: `${base}@fs${toPosix(dir).replace(/^\/?/, '/')}/` };
}

/**
 * The dev-server settings Statecraft owns: where the server listens and where
 * hot updates go. The repo's `server.hmr` or `server.ws` points at the app's
 * own setup (another port, host or proxy), which frames cannot reach. Vite 8
 * reads the client port and host from `server.ws`, earlier releases from
 * `server.hmr`. Empty objects send hot updates over this server's own port.
 *
 * `origin` makes Vite write full addresses for assets, such as fonts in CSS
 * it injects through `<style>` tags. Frames run on the canvas origin, so a
 * bare `/@fs/...` address would go to the canvas and fail. A server reached
 * under `base` behind a team server's proxy shares the canvas origin, so its
 * paths already resolve and the repo's own `server.origin` is removed.
 */
export function ownServerOptions(port: number, base = '/') {
  const origin = base === '/' ? `http://127.0.0.1:${port}` : undefined;
  return { host: '127.0.0.1', port, strictPort: true, hmr: {}, ws: {}, origin };
}

/**
 * The repo's `server.watch.ignored` with `test` added. Chokidar 3 and 4 both
 * take a list that mixes globs, patterns and functions.
 */
export function withIgnored(user: unknown, test: (file: string) => boolean): unknown[] {
  const list = user === undefined || user === null ? [] : Array.isArray(user) ? user : [user];
  return [...list, test];
}

function frameSourcesPlugin(ctx: FrameSourcesContext) {
  const patched = new Set<string>();
  return {
    name: 'statecraft:frame-sources',
    enforce: 'pre' as const,
    patched,
    transform(code: string, id: string) {
      const file = id.split('?')[0];
      const out = addFrameSources(code, file, ctx);
      if (out === null) return null;
      patched.add(file);
      return { code: out, map: null };
    },
  };
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export async function serveWithVite(input: ServeInput, preloaded?: PreloadedViteConfig): Promise<void> {
  const loadedVite = preloaded
    ? { mod: preloaded.vite, version: preloaded.vite.version }
    : await importFromRepo<ViteModule>('vite', input.configRoot);
  if (!loadedVite) {
    throw new DriverError('Vite is not installed', `Could not find the \`vite\` package from \`${input.configRoot}\`.`);
  }
  const vite = loadedVite.mod;
  const version = vite.version ?? loadedVite.version;
  if (majorOf(version) < 4) {
    throw new DriverError('Vite is too old', `Vite ${version} is installed. Statecraft needs Vite 4 or later.`, TOO_OLD_SUGGESTION);
  }

  process.env.NODE_ENV = 'development';
  const loaded = preloaded
    ? { path: preloaded.file ?? path.join(input.configRoot, 'vite.config'), config: preloaded.config }
    : await vite.loadConfigFromFile(
        { command: 'serve', mode: 'development', isSsrBuild: false, isPreview: false },
        input.configFile ?? undefined,
        input.configRoot,
      );
  const user: Record<string, any> =
    typeof input.configIndex === 'string' ? (pickConfigKey(loaded?.config, input.configIndex) as Record<string, any>) : (loaded?.config ?? {});
  const configDir = preloaded ? input.configRoot : loaded ? path.dirname(loaded.path) : input.configRoot;
  const root = user.root ? path.resolve(configDir, user.root) : configDir;

  const excluded = (name: unknown) => isExcluded(input.pluginExclude, name);
  const allPlugins = await flattenPlugins(user.plugins);
  const userPlugins = allPlugins.filter((p) => !excluded(p?.name) && !preloaded?.leaveOut?.some((l) => l.name === p?.name));
  setUserPlugins(userPlugins.map((p) => String(p?.name ?? 'unnamed')));
  // Settings the excluded plugins add, such as the JSX runtime.
  const keptSettings = excludedPluginSettings(input, allPlugins.some((p) => excluded(p?.name)), !!preloaded, 'dev server');
  // Written to stderr directly: a repo's config can restyle console output, such as labelling it `ERROR`.
  if (keptSettings) {
    process.stderr.write(`[statecraft] ${keptSettings.note}\n`);
    if (keptSettings.settings === null) {
      warn({ code: 'excluded_plugin_settings_unreadable', message: keptSettings.note });
    }
  }

  // Panda: the stylesheet for frames goes after the repo's own.
  const pandaCss = input.classScanner?.tool === 'panda' ? pandaFramesCss(input.scratch) : null;
  const written = writeEntry(input, pandaCss ? [...input.styles, pandaCss] : input.styles, { hot: true });
  const peers = planPeers(input.configRoot, input.scratch, { live: true, framework: input.framework });
  const base = normaliseBase(input.base);
  // Code posted by frames as they are edited. Emptied on start.
  const liveFolder = path.join(input.scratch, 'live-frames');
  rmSync(liveFolder, { recursive: true, force: true });
  mkdirSync(liveFolder, { recursive: true });
  const frameFolders = [...input.frameFolders, liveFolder].map(realPath);
  checkClassScanner(input.classScanner, input.styles);
  const panda = input.classScanner?.tool === 'panda'
    ? await startPandaFrames(input.classScanner, input.configRoot, input.scratch, frameFolders)
    : null;
  const frameSourcesContext: FrameSourcesContext = {
    folders: frameFolders,
    scratch: input.scratch,
    scanner: input.classScanner,
    styles: input.styles,
  };
  prepareFrameSources(frameSourcesContext);
  // Vite does not watch the frame folders. Only CSS tools read frame files, and
  // Statecraft reloads the stylesheets itself when they change. Vite 4 and 5
  // reload the whole page for a new file that only stylesheets depend on, which
  // Tailwind 3 makes of every frame file it scans.
  const frameFolderPaths = [...new Set([...frameFolders, ...input.frameFolders.map((f) => path.resolve(f)), path.resolve(liveFolder)])];
  const isFrameFile = (file: string) =>
    frameFolderPaths.some((f) => file === f || file.startsWith(`${f}${path.sep}`) || file.startsWith(`${f}/`));
  const frameSources = frameSourcesPlugin(frameSourcesContext);
  // Set once the server has started, for `build.classScanner: unocss`.
  let unocss: UnocssFrames | null = null;
  const reloadStylesheets = async () => {
    for (const css of frameSources.patched) {
      for (const mod of server.moduleGraph.getModulesByFile(css) ?? []) {
        await server.reloadModule(mod);
      }
    }
  };

  const inlineFiles = written.inlineFiles;
  const inlineResolver = {
    name: 'statecraft:inline-sources',
    enforce: 'pre' as const,
    async resolveId(this: any, source: string, importer?: string) {
      if (!importer || !inlineFiles.has(importer) || !source.startsWith('.')) return null;
      return this.resolve(path.resolve(input.repoRoot, source), importer, { skipSelf: true });
    },
  };

  const defines: Record<string, string> = {};
  for (const [k, v] of input.defines) defines[k] = v;

  const { plugins: _p, build: userBuild, server: userServer, preview: _pv, test: _t, ...rest } = user;
  // The canvas asks this before it uses the server.
  const identify = {
    name: 'statecraft:identify',
    configureServer(server: any) {
      // Statecraft's own modules, such as the entry and prelude, are in the
      // scratch folder. When that is inside Vite's root, Vite imports them by
      // a plain path, and a repo's dev-server plugin, such as Hono's, may
      // answer that path itself. Vite's own `/@fs/` paths are left to Vite.
      const scratchUrl = ownScratchUrl(server.config.root, input.scratch, base);
      if (scratchUrl) {
        server.middlewares.use((req: any, _res: any, next: () => void) => {
          if (typeof req.url === 'string' && req.url.startsWith(scratchUrl.plain)) {
            req.url = scratchUrl.fs + req.url.slice(scratchUrl.plain.length);
          }
          next();
        });
      }
      server.middlewares.use(`${base}__statecraft/design-system`, (_req: any, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ designSystemId: input.designSystemId }));
      });
      // A frame's current code, so CSS tools see its classes before sync
      // writes the frame file.
      server.middlewares.use(`${base}__statecraft/frame`, (req: any, res: any) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'POST');
          res.end();
          return;
        }
        const url = new URL(req.url ?? '', 'http://x');
        const id = url.searchParams.get('id') ?? '';
        if (req.method !== 'POST' || !/^[\w-]{1,64}$/.test(id)) {
          res.statusCode = 400;
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= MAX_FRAME_BYTES) chunks.push(c);
        });
        req.on('end', async () => {
          try {
            if (size > MAX_FRAME_BYTES) {
              res.statusCode = 413;
              res.end();
              return;
            }
            const file = path.join(liveFolder, `${id}.jsx`);
            const code = Buffer.concat(chunks).toString('utf8');
            const previous = existsSync(file) ? readFileSync(file, 'utf8') : null;
            if (previous !== code) {
              writeFileSync(file, code);
              if (previous === null) pruneLiveFrames(liveFolder);
              await unocss?.extract(file, code);
              await reloadStylesheets();
            } else if (url.searchParams.has('force')) {
              await reloadStylesheets();
            }
            res.statusCode = 204;
            res.end();
          } catch {
            if (!res.headersSent) res.statusCode = 500;
            res.end();
          }
        });
      });
    },
  };

  // The install folder is the workspace root in a monorepo, where sibling
  // packages live.
  const allow = [
    root,
    input.repoRoot,
    input.configRoot,
    ...(input.installRoot ? [input.installRoot] : []),
    input.scratch,
    ...frameFolders,
  ].map(realPath);
  // A port given by the daemon is part of the signed path on a team server.
  // Otherwise pick one now, so the repo's own `server.port` is never used.
  const listenPort = input.port || (await freePort());
  const ownServer = ownServerOptions(listenPort, base);
  const lockServer = {
    name: 'statecraft:lock-server',
    enforce: 'post' as const,
    config(config: Record<string, any>) {
      config.server = { ...(config.server ?? {}), ...ownServer };
    },
  };
  const server = await vite.createServer({
    ...rest,
    configFile: false,
    envFile: user.envFile,
    root,
    base,
    mode: 'development',
    clearScreen: false,
    logLevel: 'info',
    appType: 'custom',
    // A tool such as Nuxt makes the whole config, and its plugins read the
    // app's entry from `build`. A plain Vite config's build settings do not
    // apply to a dev server.
    ...(preloaded ? { build: userBuild } : {}),
    plugins: [
      ...excludedSettingsPlugin(keptSettings),
      frameSources,
      identify,
      inlineResolver,
      ...(peers ? [devPeerFacadePlugin(peers, input.configRoot)] : []),
      ...userPlugins,
      lockServer,
    ],
    define: { ...(user.define ?? {}), ...defines },
    resolve: {
      ...(user.resolve ?? {}),
      alias: viteAliases(resolveAliases(input), user.resolve?.alias),
      dedupe: [
        ...new Set([...(user.resolve?.dedupe ?? []), ...(input.framework === 'vue' ? ['vue'] : ['react', 'react-dom'])]),
      ],
    },
    optimizeDeps: {
      ...(user.optimizeDeps ?? {}),
      entries: [written.entryFile, ...(peers ? [...peers.facades.values()] : [])],
    },
    server: {
      ...(userServer ?? {}),
      // Nuxt and some app setups run Vite inside their own server. This server
      // listens itself, and sends hot updates on its own port.
      middlewareMode: false,
      ...ownServer,
      // Frames run on the canvas origin, so they load these modules cross-origin.
      cors: true,
      open: false,
      proxy: undefined,
      fs: { ...(userServer?.fs ?? {}), allow: [...new Set([...(userServer?.fs?.allow ?? []), ...allow])] },
      watch: { ...(userServer?.watch ?? {}), ignored: withIgnored(userServer?.watch?.ignored, isFrameFile) },
    },
  });
  await server.listen();
  if (input.classScanner?.tool === 'unocss') {
    const container = server.environments?.client?.pluginContainer ?? server.pluginContainer;
    const ctx = unocssContext(server.config.plugins);
    const ids = await Promise.all(
      input.styles.map(async (s) => (await container.resolveId(s, written.entryFile).catch(() => null))?.id),
    );
    if (!loadsUnocssStylesheet(ids)) throw noUnocssStylesheet();
    unocss = await unocssFrames(ctx, frameFolders);
  }

  // Vite does not watch the frame folders (see `isFrameFile`), so
  // Statecraft watches the synced ones itself. When a frame file changes,
  // reload the stylesheets that scan the folders. The live folder is reloaded
  // by its endpoint.
  const synced = frameFolders.slice(0, -1);
  const changed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = async () => {
    timer = null;
    const files = [...changed];
    changed.clear();
    if (unocss) {
      for (const file of files) {
        const code = readSmall(file);
        if (code !== null) await unocss.extract(file, code);
      }
    }
    await reloadStylesheets();
  };
  const folderWatchers: FSWatcher[] = [];
  for (const folder of synced) {
    try {
      folderWatchers.push(
        watch(folder, { recursive: true }, (_event, name) => {
          if (name) changed.add(path.join(folder, String(name)));
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => void flush(), 10);
        }),
      );
    } catch (err) {
      console.error(`[statecraft] Cannot watch ${folder}: ${(err as Error)?.message ?? err}`);
    }
  }

  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : input.port;
  const origin = `http://127.0.0.1:${port}`;
  const fsPath = (file: string) => `${base}@fs${toPosix(realPath(file)).replace(/^\/?/, '/')}`;

  const peerPaths: Record<string, string> = {};
  for (const [spec, file] of peers?.facades ?? []) peerPaths[spec] = fsPath(file);

  const ready: ServeReady = {
    origin,
    bundlerVersion: version,
    entry: fsPath(written.entryFile),
    peers: peerPaths,
    preambles: [`${base}@vite/client`, ...(await reactRefreshPreamble(server, input.scratch, base))],
  };
  emitServeReady(ready);

  const stop = async () => {
    panda?.close();
    for (const w of folderWatchers) w.close();
    await server.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // The daemon closes stdin when it stops. Do not outlive it.
  process.stdin.on('end', stop);
  process.stdin.resume();
}

/**
 * React Fast Refresh needs a setup script to run in the page before any
 * component module. `@vitejs/plugin-react` and `@vitejs/plugin-react-swc`
 * expect the page's HTML to include it, and frames are not that HTML, so the
 * driver writes it as a module the frame imports first.
 *
 * The setup is needed when some plugin serves `/@react-refresh`. Asking the
 * server does not depend on the plugin's name.
 */
async function reactRefreshPreamble(server: any, scratch: string, base: string): Promise<string[]> {
  const container = server.environments?.client?.pluginContainer ?? server.pluginContainer;
  const resolved = await container?.resolveId('/@react-refresh').catch(() => null);
  if (!resolved) return [];
  const file = path.join(scratch, 'statecraft-react-refresh.js');
  writeFileSync(
    file,
    [
      // Vite adds `base` to imports itself.
      "import RefreshRuntime from '/@react-refresh';",
      'RefreshRuntime.injectIntoGlobalHook(window);',
      'window.$RefreshReg$ = () => {};',
      'window.$RefreshSig$ = () => (type) => type;',
      'window.__vite_plugin_react_preamble_installed__ = true;',
      '',
    ].join('\n'),
  );
  return [`${base}@fs${toPosix(realPath(file)).replace(/^\/?/, '/')}`];
}

/** Remove the oldest posted frames past `MAX_LIVE_FRAMES`. */
export function pruneLiveFrames(folder: string): void {
  const files = readdirSync(folder)
    .map((name) => ({ file: path.join(folder, name), at: statSync(path.join(folder, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { file } of files.slice(MAX_LIVE_FRAMES)) rmSync(file, { force: true });
}

/** `/dev/x` and `dev/x/` both become `/dev/x/`. */
export function normaliseBase(base: string | undefined): string {
  const trimmed = (base ?? '/').replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}/` : '/';
}
