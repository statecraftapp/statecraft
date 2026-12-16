// The config settings that plugins in `build.pluginFilter.exclude` add.
//
// Excluding a plugin drops its side effects, which is what the owner wants. It
// also drops the settings its `config` hook adds, such as the JSX runtime or
// `resolve.dedupe`. Those describe how the repo's code is compiled, so frames
// need them. The driver works them out in a child process: it resolves the
// repo's config as `vite build` would, once with every plugin and once without
// the excluded ones, running only `config` hooks, and keeps the difference in
// the settings listed in `KEPT_SETTINGS`. Anything a `config` hook does beside
// returning settings, such as loading `.env` files, ends with the child.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import { flattenPlugins, type ViteModule } from './adapters/vite';
import { pickConfigKey } from './pickConfig';
import { importFromRepo } from './resolvePackage';
import type { DriverInput } from './types';

/** The driver's third mode, beside a build and `serve`. */
export const EXCLUDED_SETTINGS_MODE = 'excluded-settings';
const MARK = 'STATECRAFT_EXCLUDED_SETTINGS ';
/** Well under the daemon's 90 seconds for a dev server to start. */
const CHILD_TIMEOUT_MS = 30_000;
const PARENT_PID_ENV = 'STATECRAFT_DRIVER_PID';
/**
 * The driver's own file. The driver is one bundled module, and it rewrites
 * `process.argv` to the bundler's command line before configs load, so
 * `process.argv[1]` is not it.
 */
const DRIVER_FILE = fileURLToPath(import.meta.url);

/**
 * The settings that are kept: how JSX is compiled, and which copy of a package
 * the code uses. These describe the repo's code, so frames need them. Every
 * other setting an excluded plugin adds is left out, because a plugin often
 * uses its settings to hand work to its own later steps. Examples are
 * `@vitejs/plugin-legacy`'s `define` placeholder and `@vitejs/plugin-vue-jsx`'s
 * `oxc.include`. `esbuild.jsxDev` and `oxc.jsx.development` are left to Vite,
 * which sets them from the mode. `oxc.jsx.refresh` belongs to a React Refresh
 * setup that frames do not load.
 */
const KEPT_SETTINGS: readonly (readonly string[])[] = [
  ['esbuild', 'jsx'],
  ['esbuild', 'jsxFactory'],
  ['esbuild', 'jsxFragment'],
  ['esbuild', 'jsxImportSource'],
  ['esbuild', 'jsxSideEffects'],
  ['oxc', 'jsx', 'runtime'],
  ['oxc', 'jsx', 'importSource'],
  ['oxc', 'jsx', 'pragma'],
  ['oxc', 'jsx', 'pragmaFrag'],
  ['oxc', 'jsx', 'throwIfNamespace'],
  ['resolve', 'dedupe'],
  ['resolve', 'conditions'],
];

/** The value at `at`, or `undefined` when a step on the way is not an object. */
function valueAt(value: unknown, at: readonly string[]): unknown {
  let v = value;
  for (const key of at) {
    if (!v || typeof v !== 'object') return undefined;
    v = (v as Record<string, unknown>)[key];
  }
  return v;
}

function setAt(target: Record<string, unknown>, at: readonly string[], value: unknown): void {
  let t = target;
  for (const key of at.slice(0, -1)) t = (t[key] ??= {}) as Record<string, unknown>;
  t[at[at.length - 1]] = value;
}

/** The kept settings that `withAll` has and `withKept` does not. */
export function keptSettingsAdded(withAll: Record<string, any>, withKept: Record<string, any>): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const at of KEPT_SETTINGS) {
    const added = settingsAdded(valueAt(withAll, at), valueAt(withKept, at));
    if (added !== undefined) setAt(settings, at, added);
  }
  // `oxc.jsx` can also be one word, such as `preserve`.
  const jsx = valueAt(withAll, ['oxc', 'jsx']);
  if (typeof jsx === 'string' && jsx !== valueAt(withKept, ['oxc', 'jsx'])) setAt(settings, ['oxc', 'jsx'], jsx);
  return settings;
}

function safeConfigFn(fn: (...args: unknown[]) => unknown): (...args: unknown[]) => unknown {
  return function (this: unknown, ...args: unknown[]) {
    try {
      const out = fn.apply(this, args);
      if (out && typeof (out as Promise<unknown>).then === 'function') {
        return (out as Promise<unknown>).catch(() => undefined);
      }
      return out;
    } catch {
      return undefined;
    }
  };
}

/**
 * A copy of the plugin with only the hook that decides config. Its later
 * hooks, such as `configResolved` and `buildStart`, can write files or start
 * servers, which an excluded plugin must not do. When `guardErrors` is true,
 * a throwing `config` hook on an excluded plugin is ignored rather than
 * aborting config extraction for the remaining plugins.
 */
export function configHookOnly(plugin: Record<string, unknown>, guardErrors = false): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...plugin };
  for (const [key, value] of Object.entries(copy)) {
    if (key === 'config' || key === 'apply') continue;
    const hook = typeof value === 'function' || (!!value && typeof value === 'object' && typeof (value as { handler?: unknown }).handler === 'function');
    if (hook) delete copy[key];
  }
  if (guardErrors && copy.config) {
    if (typeof copy.config === 'function') {
      copy.config = safeConfigFn(copy.config as (...args: unknown[]) => unknown);
    } else if (typeof copy.config === 'object' && typeof (copy.config as { handler?: unknown }).handler === 'function') {
      const obj = copy.config as { handler: (...args: unknown[]) => unknown };
      copy.config = { ...obj, handler: safeConfigFn(obj.handler) };
    }
  }
  return copy;
}

export function isExcluded(exclude: string[], name: unknown): boolean {
  return typeof name === 'string' && exclude.some((x) => name === x || name.startsWith(`${x}:`));
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

/** `undefined` for a value that cannot leave the child process, such as a function. */
function serialised(v: unknown): Buffer | undefined {
  if (typeof v === 'function') return undefined;
  try {
    return v8.serialize(v);
  } catch {
    return undefined;
  }
}

/**
 * What `withAll` has that `withKept` does not. Objects are compared key by key.
 * For a list, only the items `withKept` lacks are kept, once each, because Vite
 * joins lists when it merges a config. Values that cannot be copied, such as
 * functions, are left out.
 */
export function settingsAdded(withAll: unknown, withKept: unknown): unknown {
  if (isPlain(withAll)) {
    const kept = isPlain(withKept) ? withKept : {};
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(withAll)) {
      const added = settingsAdded(withAll[key], kept[key]);
      if (added !== undefined) out[key] = added;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (Array.isArray(withAll)) {
    const have = new Set((Array.isArray(withKept) ? withKept : []).map((v) => serialised(v)?.toString('base64')));
    const added: unknown[] = [];
    for (const item of withAll) {
      const key = serialised(item)?.toString('base64');
      if (key === undefined || have.has(key)) continue;
      have.add(key);
      added.push(item);
    }
    return added.length > 0 ? added : undefined;
  }
  const value = serialised(withAll);
  if (withAll === undefined || value === undefined) return undefined;
  const before = serialised(withKept);
  return before && before.equals(value) ? undefined : withAll;
}

/** Dotted paths of the settings, for the build notes. */
export function settingPaths(settings: unknown, at = ''): string[] {
  if (!isPlain(settings)) return [at];
  return Object.entries(settings).flatMap(([k, v]) => settingPaths(v, at ? `${at}.${k}` : k));
}

/** Child side: print the settings the excluded plugins add, then exit. */
export async function printExcludedSettings(input: DriverInput): Promise<never> {
  process.env.NODE_ENV = 'production';
  // The driver waits for this process without running any code, so when the
  // driver is stopped nothing stops this one. Stop when the driver is gone.
  const parent = Number(process.env[PARENT_PID_ENV]);
  if (parent > 0) {
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        process.exit(1);
      }
    }, 1_000).unref();
  }
  const settings = await readExcludedSettings(input);
  await new Promise<void>((done) => process.stdout.write(`\n${MARK}${v8.serialize(settings).toString('base64')}\n`, () => done()));
  process.exit(0);
}

/**
 * The settings the excluded plugins add, resolved as `vite build` would. A dev
 * server's resolve would start dev-only work, such as React Router's type
 * generation. Only `config` hooks run, and the config is loaded fresh for each
 * resolve, so a plugin that edits the config object in place is seen too.
 */
export async function readExcludedSettings(input: DriverInput): Promise<Record<string, unknown>> {
  const loadedVite = await importFromRepo<ViteModule>('vite', input.configRoot);
  if (!loadedVite) throw new Error(`Could not find the \`vite\` package from \`${input.configRoot}\`.`);
  const vite = loadedVite.mod as ViteModule & { resolveConfig: (...args: any[]) => Promise<Record<string, any>> };
  const env = { command: 'build' as const, mode: 'production', isSsrBuild: false, isPreview: false };
  const resolve = async (keepExcluded: boolean) => {
    const loaded = await vite.loadConfigFromFile(env, input.configFile ?? undefined, input.configRoot);
    if (!loaded) throw new Error('No Vite config file was found.');
    const user: Record<string, any> =
      typeof input.configIndex === 'string' ? (pickConfigKey(loaded.config, input.configIndex) as Record<string, any>) : loaded.config;
    const configDir = path.dirname(loaded.path);
    const root = user.root ? path.resolve(configDir, user.root) : configDir;
    const plugins = (await flattenPlugins(user.plugins))
      .filter((p) => keepExcluded || !isExcluded(input.pluginExclude, p?.name))
      .map((p) => configHookOnly(p, keepExcluded && isExcluded(input.pluginExclude, p?.name)));
    return vite.resolveConfig({ ...user, configFile: false, root, plugins, logLevel: 'silent' }, 'build', 'production', 'production');
  };
  return keptSettingsAdded(await resolve(true), await resolve(false));
}

export interface ExcludedSettings {
  /** `null` when the settings could not be worked out. */
  settings: Record<string, unknown> | null;
  /** One line for the build notes. */
  note: string;
}

/**
 * Parent side. `null` when no plugin in the config is excluded, or when the
 * config comes from another tool such as Nuxt, which the child cannot load.
 * Runs the driver itself again in its third mode.
 */
export function excludedPluginSettings(
  input: DriverInput,
  anyExcluded: boolean,
  fromOtherTool: boolean,
  target: 'build' | 'dev server' = 'build',
): ExcludedSettings | null {
  if (fromOtherTool || !anyExcluded) return null;
  mkdirSync(input.scratch, { recursive: true });
  const inputFile = path.join(input.scratch, 'statecraft-excluded-settings-input.json');
  writeFileSync(inputFile, JSON.stringify(input));
  const r = spawnSync(process.execPath, [DRIVER_FILE, inputFile, EXCLUDED_SETTINGS_MODE], {
    cwd: input.configRoot,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    timeout: CHILD_TIMEOUT_MS,
    env: { ...process.env, [PARENT_PID_ENV]: String(process.pid) },
  });
  const found = new RegExp(`\\n${MARK}(\\S+)\\n`).exec(r.stdout ?? '');
  if (r.status !== 0 || !found) {
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const why = timedOut
      ? `it took longer than ${CHILD_TIMEOUT_MS / 1000} seconds`
      : (firstErrorLine(r.stderr ?? '') ??
        (r.error ? String(r.error.message) : r.status === 0 ? 'a config hook never finished' : `it stopped with exit code ${r.status}`));
    return {
      settings: null,
      note: `Could not read the config settings that excluded plugins add, so the ${target} goes without them: ${why}`,
    };
  }
  const settings = v8.deserialize(Buffer.from(found[1], 'base64')) as Record<string, unknown>;
  const paths = settingPaths(settings);
  return {
    settings,
    note:
      paths.length > 0
        ? `Kept the config settings that excluded plugins add: ${paths.join(', ')}.`
        : 'Excluded plugins add no config settings that frames use.',
  };
}

function firstErrorLine(stderr: string): string | undefined {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /error/i.test(l)) ?? lines[0])?.slice(0, 300);
}

/** The plugin that adds the settings to Statecraft's own build or server. */
export function excludedSettingsPlugin(kept: ExcludedSettings | null): object[] {
  const settings = kept?.settings;
  if (!settings || Object.keys(settings).length === 0) return [];
  return [{ name: 'statecraft:excluded-plugin-settings', config: () => settings }];
}
