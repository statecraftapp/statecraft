// Build a Next.js repo's components with Next's own webpack config.
//
// Next has no config file another tool can run: it creates its webpack config
// itself, from `next.config.*`, the project's `tsconfig.json` and its `.env`
// files. This calls the same functions `next build --webpack` calls, for the
// browser build only and with no pages, and builds with the copy of webpack
// that Next bundles. The result then goes through the webpack steps in
// `webpack.ts`, which set Statecraft's entries and output.
//
// These are Next's internal modules, not a public API. Each step names the
// module it needs, so an error after a Next upgrade says what moved.
//
// Rules in `next.config`'s `turbopack.rules` run webpack-compatible loaders.
// Webpack builds ignore them, so a repo that sets up Tailwind there (as
// `create-next-app` does) would get no Tailwind. Rules that keep the file's
// type run here before Next's own loaders. Rules that change the type, such
// as SVG files loaded as React components, are left out with a note.

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { majorOf } from '../resolvePackage';
import { DriverError, TOO_OLD_SUGGESTION, type DriverInput } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface NextBundler {
  version: string;
  create: (config: any) => any;
  DefinePlugin: new (defs: Record<string, string>) => unknown;
  require: NodeRequire;
  /** Resolves from Next's own folder. With pnpm, Next's own dependencies,
   * such as `@next/env`, resolve only from there. */
  nextOwnRequire: NodeRequire;
  dir: string;
}

function nextRequire(dir: string): NodeRequire {
  return createRequire(path.join(dir, 'package.json'));
}

function load(require: NodeRequire, id: string): any {
  try {
    return require(id);
  } catch (err) {
    throw new DriverError(
      'Could not load part of Next.js',
      `Statecraft uses \`${id}\` from your installed Next.js, and it did not load: ${(err as Error).message}`,
      'Check that dependencies are installed. If you upgraded Next.js, this version may not be supported yet.',
    );
  }
}

export function loadNextBundler(configRoot: string): NextBundler {
  const dir = realpathSync(configRoot);
  const require = nextRequire(dir);
  let pkg: { version?: string };
  try {
    pkg = require('next/package.json');
  } catch {
    throw new DriverError(
      'Next.js is not installed',
      `Could not find the \`next\` package from \`${configRoot}\`.`,
      'Install your dependencies, or check `build.bundlerRoot` in statecraft.yaml.',
    );
  }
  const version = String(pkg.version ?? '0.0.0');
  if (majorOf(version) < 15) {
    throw new DriverError('Next.js is too old', `Next.js ${version} is installed. Statecraft needs Next.js 15 or later.`, TOO_OLD_SUGGESTION);
  }
  const compiled = load(require, 'next/dist/compiled/webpack/webpack');
  if (typeof compiled.init === 'function') compiled.init();
  const webpack = compiled.webpack;
  return {
    version: `${version} (webpack ${webpack.version})`,
    create: webpack,
    DefinePlugin: webpack.DefinePlugin,
    require,
    nextOwnRequire: createRequire(require.resolve('next/package.json')),
    dir,
  };
}

export interface NextConfigResult {
  config: Record<string, any>;
  file: string | null;
  /** Rules from `turbopack.rules`, as webpack rules, to run first. */
  extraRules: any[];
  /** URL prefix Next writes into CSS for its own files, such as `/_next/`. */
  cssUrlPrefixes: string[];
  /** webpack layer for the entries. Set for an App Router app. */
  entryLayer?: string;
  notes: string[];
}

/** Next's own client webpack config for a production build. */
export async function loadNextConfig(input: DriverInput, bundler: NextBundler): Promise<NextConfigResult> {
  const { require, nextOwnRequire, dir } = bundler;
  // Statecraft's builds are not the person's app builds. Do not report them.
  process.env.NEXT_TELEMETRY_DISABLED = '1';
  load(nextOwnRequire, '@next/env').loadEnvConfig(dir, false);
  const { PHASE_PRODUCTION_BUILD } = load(require, 'next/constants');
  const nextConfig = await load(require, 'next/dist/server/config').default(PHASE_PRODUCTION_BUILD, dir);
  // Frames run without a Next.js server, so there is no `/_next/image`
  // endpoint to resize images. `next/image` uses each image's own address.
  nextConfig.images = { ...(nextConfig.images ?? {}), unoptimized: true };
  // `next build` loads Next's compiler first. Its minifier needs it even when
  // every module comes from the cache and the compile loader never runs.
  const swc = load(require, 'next/dist/build/swc');
  if (typeof swc.loadBindings === 'function') await swc.loadBindings(nextConfig.experimental?.useWasmBinary);
  const { findPagesDir } = load(require, 'next/dist/lib/find-pages-dir');
  const { pagesDir, appDir } = findPagesDir(dir);
  const webpackConfig = load(require, 'next/dist/build/webpack-config');
  const { trace } = load(require, 'next/dist/trace');
  const info = await webpackConfig.loadProjectInfo({ dir, config: nextConfig, dev: false });
  const config = await webpackConfig.default(dir, {
    buildId: 'statecraft',
    encryptionKey: Buffer.alloc(32).toString('base64'),
    config: nextConfig,
    compilerType: 'client',
    dev: false,
    entrypoints: {},
    pagesDir,
    appDir,
    rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
    runWebpackSpan: trace('statecraft-build'),
    isCompileMode: false,
    previewProps: { previewModeId: '', previewModeSigningKey: '', previewModeEncryptionKey: '' },
    ...info,
  });
  const { rules, notes } = turbopackRules(nextConfig.turbopack?.rules, require);
  const resolved = turbopackResolve(nextConfig.turbopack, dir);
  notes.push(...resolved.notes);
  if (Object.keys(resolved.alias).length > 0 || resolved.extensions) {
    config.resolve ??= {};
    config.resolve.alias = { ...(config.resolve.alias ?? {}), ...resolved.alias };
    if (resolved.extensions) config.resolve.extensions = resolved.extensions;
  }
  if (appDir) {
    const constants = load(require, 'next/dist/lib/constants');
    const alias = constants.RSC_ACTION_CLIENT_WRAPPER_ALIAS ?? 'private-next-rsc-action-client-wrapper';
    // Next sets this alias again in its rules for each layer, which win over
    // `resolve.alias`. The replacement plugin rewrites the import before that.
    const standIn = writeServerActionStandIn(input.scratch);
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    config.plugins = [
      ...(config.plugins ?? []),
      new (bundler.create as any).NormalModuleReplacementPlugin(new RegExp(`^${escaped}$`), standIn),
    ];
    notes.push('Server actions do not run in frames. Calling one does nothing and returns nothing.');
  }
  const prefix = `${String(nextConfig.assetPrefix || nextConfig.basePath || '').replace(/\/$/, '')}/_next/`;
  return {
    config,
    file: nextConfig.configFile ?? null,
    extraRules: rules,
    notes,
    cssUrlPrefixes: [prefix],
    // In an App Router app, components compile in Next's App Router browser
    // layer, as in the app's own build: React is Next's own copy, and a
    // `"use server"` file becomes a stub that calls the server.
    entryLayer: appDir ? 'app-pages-browser' : undefined,
  };
}

/**
 * Next turns each import of a `"use server"` file into a call to the app's
 * server, through its App Router. Frames have neither, so this stand-in makes
 * each server action do nothing, return `undefined` and say so in the console.
 */
export const SERVER_ACTION_STAND_IN = [
  '// Generated by Statecraft: server actions do not run in frames.',
  'function warn(name) {',
  "  console.warn('Statecraft: the server action ' + name + ' does not run in frames. It returned nothing.');",
  '}',
  'export function createServerReference(id, _callServer, _encode, _findSourceMapURL, name) {',
  '  return async function serverAction() {',
  '    warn(name || id);',
  '    return undefined;',
  '  };',
  '}',
  'export async function callServer(id) {',
  '  warn(id);',
  '  return undefined;',
  '}',
  'export function findSourceMapURL() {',
  '  return null;',
  '}',
  '',
].join('\n');

function writeServerActionStandIn(scratch: string): string {
  mkdirSync(scratch, { recursive: true });
  const file = path.join(scratch, 'statecraft-server-actions.js');
  writeFileSync(file, SERVER_ACTION_STAND_IN);
  return file;
}

/**
 * `turbopack.resolveAlias` and `turbopack.resolveExtensions` as webpack
 * `resolve` options. Next's webpack setup does not read them, and an app built
 * with Turbopack may depend on them. An alias with conditions uses its
 * `browser` entry, then `default`, because frames run in the browser.
 */
export function turbopackResolve(
  raw: any,
  dir: string,
): { alias: Record<string, string | string[] | false>; extensions?: string[]; notes: string[] } {
  const alias: Record<string, string | string[] | false> = {};
  const notes: string[] = [];
  const target = (v: string) => (v.startsWith('./') || v.startsWith('../') ? path.resolve(dir, v) : v);
  for (const [key, value] of Object.entries(raw?.resolveAlias ?? {})) {
    if (key.includes('*')) {
      notes.push(`Left out the \`turbopack.resolveAlias\` entry for \`${key}\`: aliases with \`*\` are not supported yet.`);
      continue;
    }
    let chosen: unknown = value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const conditions = value as Record<string, unknown>;
      chosen = 'browser' in conditions ? conditions.browser : conditions.default;
      if (chosen === undefined) {
        notes.push(`Left out the \`turbopack.resolveAlias\` entry for \`${key}\`: it has no \`browser\` or \`default\` entry.`);
        continue;
      }
    }
    if (chosen === false) alias[key] = false;
    else if (typeof chosen === 'string') alias[key] = target(chosen);
    else if (Array.isArray(chosen)) alias[key] = chosen.filter((x): x is string => typeof x === 'string').map(target);
  }
  const extensions = Array.isArray(raw?.resolveExtensions) ? raw.resolveExtensions.filter((x: unknown) => typeof x === 'string') : undefined;
  if (Object.keys(alias).length > 0) notes.push(`Used ${Object.keys(alias).length} \`turbopack.resolveAlias\` entr${Object.keys(alias).length === 1 ? 'y' : 'ies'} from your Next config.`);
  if (extensions) notes.push('Used `turbopack.resolveExtensions` from your Next config.');
  return { alias, extensions, notes };
}

const EXTENSION = /\.([a-z0-9]+)$/i;

/** A Turbopack rule key, such as `*.css` or `*.module.scss`, as a pattern. */
function globToRegExp(glob: string): RegExp {
  const parts = glob.split('**').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'));
  return new RegExp(`${parts.join('.*')}$`);
}

function loaderEntry(l: any, require: NodeRequire): { loader: string; options?: unknown } {
  const name = typeof l === 'string' ? l : l?.loader;
  if (typeof name !== 'string') throw new DriverError('Bad turbopack rule', `A loader in \`turbopack.rules\` has no name.`);
  let resolved: string;
  try {
    resolved = require.resolve(name);
  } catch {
    throw new DriverError(
      'Loader not installed',
      `\`turbopack.rules\` in your Next config uses \`${name}\`, which is not installed.`,
      'Install your dependencies.',
    );
  }
  return typeof l === 'string' ? { loader: resolved } : { loader: resolved, options: l.options };
}

export function turbopackRules(raw: unknown, require: NodeRequire): { rules: any[]; notes: string[] } {
  const rules: any[] = [];
  const notes: string[] = [];
  if (!raw || typeof raw !== 'object') return { rules, notes };
  for (const [glob, value] of Object.entries(raw as Record<string, unknown>)) {
    for (const item of Array.isArray(value) && value.some((v) => v && typeof v === 'object' && 'loaders' in v) ? value : [value]) {
      type TurbopackRule = { loaders?: unknown[]; as?: string; condition?: unknown };
      const rule: TurbopackRule = Array.isArray(item) ? { loaders: item } : (item as TurbopackRule);
      if (!rule || !Array.isArray(rule.loaders)) continue;
      if (rule.condition !== undefined) {
        notes.push(`Left out the \`turbopack.rules\` entry for \`${glob}\`: rules with a \`condition\` are not supported yet.`);
        continue;
      }
      const from = EXTENSION.exec(glob)?.[1];
      const to = rule.as ? EXTENSION.exec(rule.as)?.[1] : from;
      if (!from || from !== to) {
        notes.push(`Left out the \`turbopack.rules\` entry for \`${glob}\`${rule.as ? ` (as \`${rule.as}\`)` : ''}: rules that change a file's type are not supported yet.`);
        continue;
      }
      rules.push({ test: globToRegExp(glob), enforce: 'pre', use: rule.loaders.map((l) => loaderEntry(l, require)) });
      notes.push(`Ran the \`turbopack.rules\` entry for \`${glob}\` before Next's own loaders.`);
    }
  }
  return { rules, notes };
}
