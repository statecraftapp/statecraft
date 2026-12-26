// Post-flight headless render harness: loads the DS bundle in JSDOM and runs
// in-process SSR for each committed state so render exceptions feed back to
// the agent loop.
//   React: JSX → @babel/standalone → React.createElement → renderToStaticMarkup
//   Vue:   <template> → @vue/compiler-dom → render fn → renderToString (see `vueRender.ts`)
//
// Catches synchronous render/`setup()` throws and missing component statics.
// Does NOT catch post-mount effects (`useEffect`/`onMounted`), layout/CSS, or
// async errors after initial paint (JSDOM has no layout engine).

import { compileFunction } from 'node:vm';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve as resolvePath } from 'node:path';
import type { TraceMap } from '@jridgewell/trace-mapping';
import {
  attributeStack,
  readSourceMap,
  toTraceMap,
} from './moduleAttribution';
import { pathToFileURL } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transform as babelTransform } from '@babel/standalone';
import { JSDOM } from 'jsdom';
import type { ParsedDs } from './yamlScope.js';
import { relativeImports, saveBundleTree } from './bundleTree.js';
import { CanvasRouterIsolation } from './serverRouterIsolation.js';
import { resolveNextShim } from './peerShims.js';
import { classifyError, clampStack, type RenderError } from './renderErrors.js';
import { renderVueSnippet, vueRuntime, type VueRuntime } from './vueRender.js';
import { isBindableIdentifier, resolveForwardedGlobals } from './realmGlobals.js';
import { log } from './log.js';

// `require` isn't available in ESM. We need a CommonJS-style require for
// the bundle shim (the published DS bundle's `require('react-dom')` etc.
// has to land somewhere). createRequire bound to this file's URL gives us
// one that resolves from the worker's node_modules.
const cjsRequire = createRequire(import.meta.url);

/**
 * The React a snippet renders with. Usually the worker's own React. A bundle
 * built with the repo's own bundler carries its own React under `peers/`, and
 * its components only work with that copy, so the harness renders with it.
 */
interface ReactRuntime {
  React: typeof React;
  renderToStaticMarkup: (element: React.ReactElement) => string;
  /** Wraps an element in the router providers the canvas adds. */
  wrapRouter: (element: React.ReactElement) => React.ReactElement;
}

const HOST_RUNTIME: ReactRuntime = {
  React,
  renderToStaticMarkup,
  wrapRouter: (element) => React.createElement(CanvasRouterIsolation, null, element),
};

export interface StateToRender {
  /** Stable id, used to correlate the result. */
  stateId: string;
  /** Display name for log messages. */
  name: string;
  /** The source the agent committed: JSX for React, a `<template>` block for Vue. */
  jsx: string;
}

export interface StateRenderResult {
  stateId: string;
  name: string;
  ok: boolean;
  /** Non-null when ok=false. Shape + categories in `renderErrors.ts`. */
  error?: RenderError;
}

export interface RenderRunResult {
  results: StateRenderResult[];
  /** True if every state rendered. */
  ok: boolean;
  /** Set when the bundle itself couldn't be loaded: no per-state rendering attempted. */
  fatal?: { message: string; module?: string };
  /**
   * Why no state was checked, when the harness cannot render with the React
   * or Vue the bundle provides. `results` is then empty. It is not a failure.
   */
  skipped?: string;
}

/**
 * The bundle's own React and Vue files, beside its entry. A bundle built with
 * the repo's own bundler ships them under `peers/`, and the canvas maps a
 * frame's imports to them (`bundlePeerUrls` in `backend/lib/bundlePeers.ts`),
 * so frames render with the bundle's React. The render check reads the same
 * files, so it renders with the same React. `loadOwnReactRuntime` and
 * `loadOwnVueRuntime` read them.
 */
export const OWN_PEER_FILES: Record<'react' | 'vue', string[]> = {
  react: [
    './peers/react.js',
    './peers/react-dom__server.js',
    './peers/react-router-dom.js',
    './peers/wouter.js',
    './peers/wouter__memory-location.js',
  ],
  vue: ['./peers/vue.js', './peers/vue__server-renderer.js'],
};

/** The skip reason for a bundle with its own React or Vue but no server renderer for it. */
export function ownRuntimeWithoutServerRenderer(framework: 'react' | 'vue'): string {
  const name = framework === 'vue' ? 'Vue' : 'React';
  return `The design system's bundle has its own ${name} but no server renderer for it, so Statecraft did not check the frames. Rebuild the design system to check them.`;
}

/**
 * Load the published DS bundle once, then render each state in turn.
 * Returns a structured result per state. Never throws; load failures
 * surface as `fatal`.
 */
export async function renderStates(args: {
  parsedDs: ParsedDs;
  states: StateToRender[];
}): Promise<RenderRunResult> {
  if (args.states.length === 0) {
    return { results: [], ok: true };
  }

  let bundleScope: Record<string, unknown>;
  let cleanup: () => Promise<void>;
  let runtime: ReactRuntime | undefined;
  let ownVue: VueRuntime | undefined;
  try {
    let skipped: string | undefined;
    ({ scope: bundleScope, cleanup, runtime, vueRuntime: ownVue, skipped } = await loadBundleScope(args.parsedDs));
    if (skipped) {
      await cleanup();
      return { results: [], ok: true, skipped };
    }
  } catch (err) {
    // Bundle load failed, so the harness can't render anything. Returning
    // `ok: true` per-state with a `fatal` annotation reads as "no
    // refinement needed" to the agent's refinement loop in `index.ts`,
    // which used to hide real failures (e.g. `requireShim` not recognising
    // `clsx`) behind a green checkmark. This surfaces the load failure as
    // a per-state error instead, so the agent gets concrete feedback and a
    // refinement pass.
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error && err.stack ? clampStack(err.stack) : undefined;
    const module = moduleOfError(err);
    return {
      results: args.states.map((s) => ({
        stateId: s.stateId,
        name: s.name,
        ok: false,
        error: { message, stack, module, category: 'bundle_load_failed' as const },
      })),
      ok: false,
      fatal: { message, module },
    };
  }

  const results: StateRenderResult[] = [];
  try {
    for (const state of args.states) {
      const outcome = await renderSnippet(args.parsedDs.framework, state.jsx, bundleScope, runtime, ownVue);
      results.push(
        outcome.ok
          ? { stateId: state.stateId, name: state.name, ok: true }
          : { stateId: state.stateId, name: state.name, ok: false, error: outcome.error },
      );
    }
  } finally {
    await cleanup();
  }
  return { results, ok: results.every((r) => r.ok) };
}

// ------ DS component render check -----------------------------------------

export interface ComponentRenderResult {
  /** Component name (the catalog `name` / scope identifier). */
  name: string;
  ok: boolean;
  /** Non-null when ok=false. Same shape/classification as state renders. */
  error?: RenderError;
}

export interface DsComponentRenderRunResult {
  results: ComponentRenderResult[];
  /** True if every component rendered. */
  ok: boolean;
  /** Set when the bundle itself couldn't be loaded. */
  fatal?: { message: string; module?: string };
  /**
   * Of the names passed as `probeGlobals`, the ones that are defined on the
   * realm once the bundle has run. Undefined when no probe was asked for, or
   * when the bundle never loaded. Neither case means none of the names are
   * defined.
   */
  definedGlobals?: string[];
}

/**
 * Resolve a bare specifier to a module, or `undefined` to fall through.
 * See the `peerResolve` call in `requireShim`.
 */
export type PeerResolve = (id: string) => unknown;

/**
 * Mount each DS component once headlessly with the canvas provider stack
 * (router + `frameComponent`) against a local bundle file. Never throws; load
 * failures surface as per-component errors.
 */

export async function renderDsComponents(args: {
  framework: 'react' | 'vue';
  bundleJsPath: string;
  components: { name: string; snippet: string }[];
  /**
   * Names the static free-identifier scan flagged. After the bundle has run
   * we report which of them actually exist on the realm. A bundle can define
   * its own globals as it evaluates (a vendored Prism ends with
   * `global.Prism = Prism`), and no amount of reading the source shows that,
   * so this is what separates a real missing name from a false alarm.
   */
  probeGlobals?: string[];
  /**
   * Peers to resolve from instead of the worker's `node_modules`. Set only by
   * the CLI's embedded copy, which has none. See `requireShim`.
   */
  peerResolve?: PeerResolve;
}): Promise<DsComponentRenderRunResult> {
  if (args.components.length === 0) {
    return { results: [], ok: true };
  }

  let bundleJs: string;
  try {
    bundleJs = await readFile(args.bundleJsPath, 'utf8');
  } catch (err) {
    const message = `Could not read emitted bundle at ${args.bundleJsPath}: ${
      err instanceof Error ? err.message : String(err)
    }`;
    return {
      results: args.components.map((c) => ({
        name: c.name,
        ok: false,
        error: { message, category: 'bundle_load_failed' as const },
      })),
      ok: false,
      fatal: { message },
    };
  }

  let scope: Record<string, unknown>;
  let realm: Record<string, unknown>;
  let runtime: ReactRuntime | undefined;
  let ownVue: VueRuntime | undefined;
  try {
    ({ scope, realm, runtime, vueRuntime: ownVue } = loadBundleScopeFromText(
      bundleJs,
      args.framework,
      dirname(args.bundleJsPath),
      args.bundleJsPath,
      args.peerResolve,
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error && err.stack ? clampStack(err.stack) : undefined;
    // `module` is why this path is reported separately: one cause fans out to N
    // identical per-component errors, and without it none of them says what
    // threw.
    const module = moduleOfError(err);
    return {
      results: args.components.map((c) => ({
        name: c.name,
        ok: false,
        error: { message, stack, module, category: 'bundle_load_failed' as const },
      })),
      ok: false,
      fatal: { message, module },
    };
  }

  const results: ComponentRenderResult[] = [];
  for (const c of args.components) {
    const outcome = await renderSnippet(args.framework, c.snippet, scope, runtime, ownVue);
    results.push(
      outcome.ok ? { name: c.name, ok: true } : { name: c.name, ok: false, error: outcome.error },
    );
  }
  // Probed after the renders rather than straight after load: rendering a
  // component can pull in a lazily-imported chunk whose module body defines the
  // name. Still not exhaustive, since a chunk no component here reaches never
  // runs, so a surviving name is reported rather than treated as proof.
  const definedGlobals = args.probeGlobals
    ? args.probeGlobals.filter((name) => realm[name] !== undefined)
    : undefined;
  return { results, ok: results.every((r) => r.ok), definedGlobals };
}

// ------ Internal helpers --------------------------------------------------

/**
 * Render one snippet against the loaded bundle scope, dispatching on framework.
 * The single seam between the two paths: everything either side of it (bundle
 * loading, error classification, result shapes) is shared.
 */
function renderSnippet(
  framework: 'react' | 'vue',
  source: string,
  scope: Record<string, unknown>,
  runtime: ReactRuntime = HOST_RUNTIME,
  ownVue?: VueRuntime,
): Promise<{ ok: true } | { ok: false; error: RenderError }> {
  return framework === 'vue'
    ? renderVueSnippet(source, scope, ownVue)
    : Promise.resolve(renderReactSnippet(source, scope, runtime));
}

/**
 * Babel-transform a JSX snippet into an element, then render it through the
 * canvas provider stack. Returns a tagged result rather than throwing.
 * Shared by state renders and DS component renders.
 */
function renderReactSnippet(
  jsx: string,
  scope: Record<string, unknown>,
  runtime: ReactRuntime,
): { ok: true } | { ok: false; error: RenderError } {
  // Babel-transform the JSX into a React.createElement call expression.
  let transformedCode: string;
  try {
    const wrapped = `(() => (${jsx}))`;
    const transformed = babelTransform(wrapped, {
      presets: [['react', { runtime: 'classic' }]],
    });
    if (!transformed.code) throw new Error('Babel returned no code');
    transformedCode = transformed.code;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { message, category: 'parse_error' } };
  }

  // Build the element tree. The wrapper produces a thunk; calling it once
  // gives us the React element to render. Any thrown error inside the
  // component's body (synchronous render) propagates here.
  try {
    const fn = makeThunkFn(transformedCode, scope, runtime.React);
    const element = fn() as React.ReactElement;
    renderWithProviders(element, scope, runtime);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: classifyError(err) };
  }
}

/**
 * Render one element through the same provider stack the browser canvas
 * wraps every rendered state/component in, so the harness sees the same
 * `useContext` lookups. Throws if any descendant throws during render.
 *
 * Wrap order mirrors `src/canvas/IframeStateFrame.tsx` (innermost out):
 *   element → CanvasRouterIsolation → frameComponent
 * `frameComponent` is the bundle's exported frame wrapper (from the
 * manifest's `frame:` / `frameSource:`). It carries the containing-app
 * context (a `ThemeProvider`, a query client, route stubs), so a
 * react-jss / MUI / styled-components component that reads `theme` from
 * context renders here exactly as it will on the canvas, and throws here
 * if the frame doesn't supply it.
 */
function renderWithProviders(
  element: React.ReactElement,
  scope: Record<string, unknown>,
  runtime: ReactRuntime,
): void {
  const { React } = runtime;
  const routed = runtime.wrapRouter(element);
  const FrameComponent = scope.frameComponent as React.ComponentType<{
    children?: React.ReactNode;
  }> | undefined;
  const wrapped =
    typeof FrameComponent === 'function'
      ? React.createElement(FrameComponent, null, routed)
      : routed;
  // renderToStaticMarkup will throw if any descendant throws during render.
  runtime.renderToStaticMarkup(wrapped);
}

/**
 * Convert the Babel-transformed thunk source into an executable function
 * that closes over `React` plus the bundle scope. Uses a real
 * `new Function` rather than `vm` for simplicity; the scope object is
 * fully controlled by us, and the JSX has already passed the static check
 * by the time renderHarness runs on it.
 */
function makeThunkFn(
  transformedCode: string,
  scope: Record<string, unknown>,
  React: ReactRuntime['React'],
): () => unknown {
  // The wrapped form is `(() => (...))`: Babel returns this as the
  // expression result. We want to extract it as a value, so we wrap in
  // `return` and pass React + the scope as arguments.
  const scopeKeys = Object.keys(scope);
  // These names come from a design system's own YAML `scope:`, which nothing
  // validates as JavaScript. A `class` or `2col` entry is a bare SyntaxError
  // from `new Function` naming neither the design system nor the key. Throw
  // with the name instead of dropping it, because a silently dropped scope
  // entry resurfaces as a `ReferenceError` inside the snippet with nothing
  // pointing at the cause.
  const unbindable = scopeKeys.filter((k) => !isBindableIdentifier(k));
  if (unbindable.length > 0) {
    throw new Error(
      `Design system scope ${unbindable.length === 1 ? 'name' : 'names'} ` +
        `${unbindable.map((k) => JSON.stringify(k)).join(', ')} ` +
        `cannot be bound: not ${unbindable.length === 1 ? 'a valid' : 'valid'} ` +
        `JavaScript ${unbindable.length === 1 ? 'identifier' : 'identifiers'}. ` +
        `Rename in the design system's YAML \`scope:\` (an \`As Alias\` entry works).`,
    );
  }
  const scopeValues = scopeKeys.map((k) => scope[k]);
  // `transformedCode` ends in a trailing semicolon for the expression
  // statement; turn it back into a return statement.
  const body = `return ${transformedCode.replace(/;\s*$/, '')};`;
  // First two params are React + Fragment (always-in-scope identifiers),
  // remaining are the DS scope binding names.
  const fn = new Function('React', 'Fragment', ...scopeKeys, body) as (
    ...args: unknown[]
  ) => unknown;
  const thunk = fn(React, React.Fragment, ...scopeValues) as () => unknown;
  return thunk;
}


/**
 * Name we bind `import.meta` to inside the bundle wrapper.
 *
 * The bundle body runs via `new Function`, where `import.meta` is a hard
 * SyntaxError. Babel's CJS transform leaves it alone, so any bundle
 * containing it failed to evaluate at all, taking every component in the run
 * with it and reporting a cause that named neither the design system nor the
 * module. Vite-built libraries increasingly emit it (`import.meta.url` for
 * asset URLs, `import.meta.env` for mode flags), and Nuxt UI is one.
 */
const IMPORT_META_BINDING = '__scImportMeta';

/**
 * Babel plugin rewriting `import.meta` to that binding.
 *
 * Deliberately a rewrite rather than a shim on the realm. `import.meta` is
 * syntax rather than a global, so there is nothing to attach it to; the only way
 * to make it evaluable inside a function body is to replace it before parsing.
 */
function importMetaPlugin({ types: t }: { types: typeof import('@babel/types') }) {
  return {
    visitor: {
      MetaProperty(path: { replaceWith: (node: unknown) => void }) {
        path.replaceWith(t.identifier(IMPORT_META_BINDING));
      },
    },
  };
}

/**
 * The value bound to it. `url` is a real file URL so `new URL('./x', …)`
 * resolves; `env` mirrors the daemon's build-time `define` of production mode,
 * so a library takes the same branch it would on the canvas.
 */
function importMetaValue(baseDir: string | undefined): Record<string, unknown> {
  const base = baseDir ? pathToFileURL(join(baseDir, 'bundle.js')).href : 'file:///bundle.js';
  return {
    url: base,
    env: { MODE: 'production', DEV: false, PROD: true, SSR: false, BASE_URL: './' },
    resolve: (spec: string) => new URL(spec, base).href,
  };
}

// ------ Babel ESM→CJS transform cache -------------------------------------
// Two-layer cache for synchronous `@babel/standalone` chunk transforms:
// 1. In-memory LRU keyed by SHA-256 of version + filename + source + inputSourceMap.
// 2. Optional atomic on-disk cache (`STATECRAFT_BABEL_CACHE_DIR` or tmpdir;
//    disable with `0`/`false`/`off`/`none`). All FS errors are swallowed.

const BABEL_CACHE_VERSION = 'sc-esm-cjs-v1';
const MEMORY_TRANSFORM_CACHE_MAX = 512;
const DISK_TRANSFORM_CACHE_MAX = 1024;
const DISK_PRUNE_INTERVAL = 64;

export interface CachedModuleTransform {
  code: string;
  map: unknown;
}

export interface BabelTransformCacheStats {
  memoryHits: number;
  diskHits: number;
  misses: number;
  memorySize: number;
}

const memoryTransformCache = new Map<string, CachedModuleTransform>();
const transformCacheStats = { memoryHits: 0, diskHits: 0, misses: 0 };
let diskWritesSincePrune = 0;

/** Reset the in-memory Babel transform cache and stats. Intended for tests. */
export function clearBabelTransformCache(): void {
  memoryTransformCache.clear();
  transformCacheStats.memoryHits = 0;
  transformCacheStats.diskHits = 0;
  transformCacheStats.misses = 0;
  diskWritesSincePrune = 0;
}

/** Snapshot of in-process Babel transform cache counters. Intended for tests/diagnostics. */
export function getBabelTransformCacheStats(): BabelTransformCacheStats {
  return {
    memoryHits: transformCacheStats.memoryHits,
    diskHits: transformCacheStats.diskHits,
    misses: transformCacheStats.misses,
    memorySize: memoryTransformCache.size,
  };
}

function resolveDiskCacheDir(overrideDir?: string | null): string | null {
  if (overrideDir === null) return null;
  const raw = overrideDir !== undefined ? overrideDir : process.env.STATECRAFT_BABEL_CACHE_DIR;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || /^(0|false|off|none)$/i.test(trimmed)) return null;
    return trimmed;
  }
  return join(tmpdir(), 'statecraft-babel-cache');
}

function computeModuleTransformKey(
  source: string,
  filename: string,
  inputSourceMap: unknown,
): string {
  const hash = createHash('sha256');
  hash.update(BABEL_CACHE_VERSION);
  hash.update('\0');
  hash.update(filename);
  hash.update('\0');
  hash.update(source);
  hash.update('\0');
  if (inputSourceMap !== undefined) {
    hash.update('map:');
    hash.update(JSON.stringify(inputSourceMap));
  } else {
    hash.update('nomap');
  }
  return hash.digest('hex');
}

function memoryCacheGet(key: string): CachedModuleTransform | undefined {
  const hit = memoryTransformCache.get(key);
  if (hit === undefined) return undefined;
  // Refresh LRU recency.
  memoryTransformCache.delete(key);
  memoryTransformCache.set(key, hit);
  return hit;
}

function memoryCacheSet(key: string, value: CachedModuleTransform): void {
  if (memoryTransformCache.has(key)) memoryTransformCache.delete(key);
  memoryTransformCache.set(key, value);
  while (memoryTransformCache.size > MEMORY_TRANSFORM_CACHE_MAX) {
    const oldest = memoryTransformCache.keys().next().value;
    if (oldest === undefined) break;
    memoryTransformCache.delete(oldest);
  }
}

function diskCacheRead(cacheDir: string, key: string): CachedModuleTransform | null {
  try {
    const filePath = join(cacheDir, `${key}.json`);
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { code?: unknown; map?: unknown };
    if (typeof parsed?.code !== 'string') return null;
    const map = parsed.map === undefined ? null : parsed.map;
    if (map !== null && typeof map !== 'object') return null;
    return { code: parsed.code, map };
  } catch {
    return null;
  }
}

function pruneDiskCacheIfNeeded(cacheDir: string): void {
  diskWritesSincePrune++;
  if (diskWritesSincePrune < DISK_PRUNE_INTERVAL) return;
  diskWritesSincePrune = 0;
  try {
    const entries = readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
    if (entries.length <= DISK_TRANSFORM_CACHE_MAX) return;
    const targetCount = Math.floor(DISK_TRANSFORM_CACHE_MAX * 0.75);
    const withMtime = entries
      .map((name) => {
        const full = join(cacheDir, name);
        try {
          return { full, mtimeMs: statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => x !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = withMtime.length - targetCount;
    for (let i = 0; i < toRemove; i++) {
      try {
        unlinkSync(withMtime[i].full);
      } catch {
        // Concurrent process may have already removed it.
      }
    }
  } catch {
    // Best-effort pruning only.
  }
}

function diskCacheWrite(cacheDir: string, key: string, value: CachedModuleTransform): void {
  let tmpPath: string | undefined;
  try {
    mkdirSync(cacheDir, { recursive: true });
    const targetPath = join(cacheDir, `${key}.json`);
    tmpPath = join(cacheDir, `${key}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(tmpPath, JSON.stringify({ code: value.code, map: value.map ?? null }), 'utf8');
    renameSync(tmpPath, targetPath);
    tmpPath = undefined;
    pruneDiskCacheIfNeeded(cacheDir);
  } catch {
    if (tmpPath) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
}

/**
 * Transform an ESM bundle or chunk to CommonJS via `@babel/standalone`,
 * preserving `importMetaPlugin` and `inputSourceMap` composition, backed by
 * the in-memory LRU cache and optional on-disk content-hash cache.
 */
export function transformModuleToCjs(
  source: string,
  filename: string,
  inputSourceMap: unknown,
  opts?: {
    cacheDir?: string | null;
    cacheKeyFilename?: string;
    transformFn?: typeof babelTransform;
  },
): CachedModuleTransform {
  const key = computeModuleTransformKey(
    source,
    opts?.cacheKeyFilename ?? filename,
    inputSourceMap,
  );
  const memHit = memoryCacheGet(key);
  if (memHit !== undefined) {
    transformCacheStats.memoryHits++;
    return memHit;
  }

  const diskDir = resolveDiskCacheDir(opts?.cacheDir);
  if (diskDir) {
    const diskHit = diskCacheRead(diskDir, key);
    if (diskHit !== null) {
      transformCacheStats.diskHits++;
      memoryCacheSet(key, diskHit);
      return diskHit;
    }
  }

  transformCacheStats.misses++;
  const runBabel = opts?.transformFn ?? babelTransform;
  const transformed = runBabel(source, {
    presets: [['env', { targets: { node: '20' }, modules: 'cjs' }]],
    plugins: [importMetaPlugin],
    filename,
    sourceMaps: Boolean(inputSourceMap),
    // Babel's own map type declares non-null `sources`; the spec allows null
    // entries, so the two shapes differ only in strictness.
    inputSourceMap: inputSourceMap as never,
  });
  if (!transformed.code) throw new Error('Babel returned no code');
  const result: CachedModuleTransform = {
    code: transformed.code,
    map: transformed.map ?? null,
  };
  memoryCacheSet(key, result);
  if (diskDir) diskCacheWrite(diskDir, key, result);
  return result;
}

/**
 * Download the bundle JS, evaluate it in a JSDOM realm, and return the
 * named exports as a flat scope object. Throws if the bundle can't be
 * fetched or evaluated.
 */
async function loadBundleScope(parsedDs: ParsedDs): Promise<{
  scope: Record<string, unknown>;
  cleanup: () => Promise<void>;
  runtime?: ReactRuntime;
  vueRuntime?: VueRuntime;
  skipped?: string;
}> {
  if (!parsedDs.bundleJsUrl) {
    throw new Error('Design system has no published bundle URL (bundleJsUrl is null).');
  }
  const res = await fetch(parsedDs.bundleJsUrl);
  if (!res.ok) {
    throw new Error(`Bundle fetch returned ${res.status} from ${parsedDs.bundleJsUrl}`);
  }
  const bundleJs = await res.text();
  if (relativeImports(bundleJs).length === 0) {
    return { scope: loadBundleScopeFromText(bundleJs, parsedDs.framework).scope, cleanup: async () => {} };
  }
  // A code-split bundle. Its chunks resolve against the entry's own address,
  // as they do on the canvas and in Play. They stay on disk until the renders
  // end, because a lazy chunk is read when a component first mounts.
  const dir = await mkdtemp(join(tmpdir(), 'sc-bundle-'));
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    const entryPath = await saveBundleTree({
      entryUrl: parsedDs.bundleJsUrl,
      entryText: bundleJs,
      destDir: dir,
      alsoFetch: OWN_PEER_FILES[parsedDs.framework],
    });
    const baseDir = dirname(entryPath);
    const loaded = loadBundleScopeFromText(bundleJs, parsedDs.framework, baseDir, entryPath);
    // Rendering with the worker's own copy would fail every frame whose
    // components use hooks, because the components hold the bundle's copy.
    const ownFile = parsedDs.framework === 'vue' ? 'vue.js' : 'react.js';
    const hasOwn = existsSync(join(baseDir, 'peers', ownFile));
    const found = parsedDs.framework === 'vue' ? loaded.vueRuntime : loaded.runtime;
    const skipped = hasOwn && !found ? ownRuntimeWithoutServerRenderer(parsedDs.framework) : undefined;
    return { scope: loaded.scope, cleanup, runtime: loaded.runtime, vueRuntime: loaded.vueRuntime, skipped };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * A throw from a module body, as opposed to from a component's render.
 *
 * Carries `module`: the design system's own source file and line, mapped back
 * through the build's source maps where they exist. The message alone
 * ("Cannot read properties of undefined (reading '_s')") names neither a
 * file nor a library, and the offending call is usually several imports
 * away from any component the manifest lists.
 */
class BundleEvalError extends Error {
  module?: string;
  /** The realm the bundle ran in, for `globalSetByBundle`. */
  realm?: Record<string, unknown>;
}

/**
 * Wrap a module-evaluation throw once, keeping the original stack.
 *
 * A bundle-level throw fails every component in the run from one shared
 * cause, and the only thing that says which cause is the frame inside the
 * bundle where it threw. Replacing the error wholesale threw that away and
 * left the agent with a message it could not act on.
 *
 * Idempotent: a chunk's throw is wrapped where it happens, so that the frame
 * naming the chunk is still on the stack, and passes through the entry's catch
 * unchanged rather than collecting a second prefix.
 */
function asBundleEvalError(
  err: unknown,
  maps: Map<string, TraceMap | null>,
  baseDir?: string,
): BundleEvalError {
  if (err instanceof BundleEvalError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error && err.stack ? clampStack(err.stack) : undefined;
  const wrapped = new BundleEvalError(`Bundle evaluation threw: ${message}`, { cause: err });
  // Attribution is extra information rather than a precondition: a malformed
  // map or an unrecognisable stack leaves the message as it was.
  try {
    wrapped.module = attributeStack(
      err instanceof Error ? err.stack : undefined,
      maps,
      baseDir,
    );
  } catch {
    wrapped.module = undefined;
  }
  if (wrapped.module) wrapped.message = `${wrapped.message} (in ${wrapped.module})`;
  if (stack) wrapped.stack = `${wrapped.message}\n${stack}`;
  return wrapped;
}

/** The mapped `file:line:col` a module-evaluation throw carries, if any. */
export function moduleOfError(err: unknown): string | undefined {
  return err instanceof BundleEvalError ? err.module : undefined;
}

/**
 * Evaluate a kind:live bundle's JS source in a JSDOM realm and return its
 * named exports as a flat scope object. Split out from `loadBundleScope` so
 * the DS-import render check can feed bundle bytes read off disk (emitted by
 * `statecraft publish --build-only --emit-bundle`) without a Backend
 * round-trip. Throws if the bundle can't be transformed or evaluated.
 */
function loadBundleScopeFromText(
  bundleJs: string,
  framework: 'react' | 'vue',
  baseDir?: string,
  entryPath?: string,
  peerResolve?: PeerResolve,
): ReturnType<typeof loadBundleScopeOnce> {
  // Module bodies get `globalThis` as a parameter bound to the realm, but a
  // bare name with no binding resolves in the worker's own Node scope. A
  // library that sets `globalThis.FLAG = false` and then reads `FLAG` (as
  // vue-i18n does with `__INTLIFY_PROD_DEVTOOLS__`) works in a browser and
  // throws here. When the name that was "not defined" is one the bundle
  // itself put on the realm, evaluate again in a fresh realm with that name
  // bound to the value it set. Nothing is written to the worker's globals.
  //
  // The bound value is the one the failed run set. A bundle that sets the name
  // again later updates the realm but not the bound name.
  const carried: Record<string, unknown> = {};
  let firstError: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      return loadBundleScopeOnce(bundleJs, framework, baseDir, entryPath, peerResolve, carried);
    } catch (err) {
      firstError ??= err;
      const realm = err instanceof BundleEvalError ? err.realm : undefined;
      const name = globalSetByBundle(err);
      if (name && !(name in carried)) carried[name] = realm?.[name];
      closeRealm(realm);
      if (!name || attempt >= 8 || Object.keys(carried).length <= attempt) {
        // A module that declares the carried name at its top level fails with
        // "already been declared", which says less than the first error.
        throw attempt > 0 && /has already been declared/.test(String((err as Error)?.message)) ? firstError : err;
      }
    }
  }
}

function closeRealm(realm: Record<string, unknown> | undefined): void {
  try {
    (realm?.close as (() => void) | undefined)?.call(realm);
  } catch {
    // Closing is clean-up only.
  }
}

/** The name in a "`X` is not defined" load error, when the bundle itself set `X` on the realm. */
export function globalSetByBundle(err: unknown): string | null {
  if (!(err instanceof BundleEvalError) || !err.realm) return null;
  const m = /([A-Za-z_$][\w$]*) is not defined/.exec(err.message);
  if (!m) return null;
  return Object.prototype.hasOwnProperty.call(err.realm, m[1]) ? m[1] : null;
}

function loadBundleScopeOnce(
  bundleJs: string,
  framework: 'react' | 'vue',
  /**
   * Directory the bundle was read from, when it came off disk. Set for the
   * DS-import render check (`--emit-bundle` writes the entry and its chunks
   * together); absent on the published-URL path, where chunks are served over
   * HTTP and there is no local tree to walk.
   */
  baseDir?: string,
  /**
   * Absolute path the entry text was read from. Only used to name the entry in
   * stack frames and to find its source map. `baseDir` still governs chunk
   * resolution, so the published-URL path (no local tree) is unaffected.
   */
  entryPath?: string,
  /**
   * Peers to resolve from, in place of the worker's `node_modules`. See the
   * call in `requireShim`; only the embedded-CLI path passes it.
   */
  peerResolve?: PeerResolve,
  /** Names the bundle set on an earlier realm and reads by bare name. See `loadBundleScopeFromText`. */
  carried: Record<string, unknown> = {},
): {
  scope: Record<string, unknown>;
  realm: Record<string, unknown>;
  runtime?: ReactRuntime;
  vueRuntime?: VueRuntime;
} {
  // JSDOM gives us a realm with `window`, `document`, etc. The bundle's
  // top-level may touch these (e.g., feature detection, portal container
  // creation). We don't use the JSDOM document for rendering (that's done
  // via the framework's server renderer below), but creating the realm
  // avoids ReferenceError on module load.
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'https://localhost/',
    pretendToBeVisual: true,
  });
  const realm = dom.window as unknown as Record<string, unknown>;
  // JSDOM's window has no TextEncoder or TextDecoder, which browsers have.
  // Bundles that read them from `globalThis`, such as protobuf's, stop
  // loading without them. Node's own match the browser's.
  realm.TextEncoder ??= TextEncoder;
  realm.TextDecoder ??= TextDecoder;

  const exportsObj: Record<string, unknown> = {};
  const moduleObj: { exports: unknown } = { exports: exportsObj };
  const chunkCache = new Map<string, Record<string, unknown>>();

  // Source map per compiled module, keyed by absolute path: distinguishes
  // bundle frames from host peers and maps positions back to repo source.
  // Entries without maps are recorded as `null`.
  const moduleMaps = new Map<string, TraceMap | null>();
  const entryFilename = entryPath ?? '<ds-bundle>';

  // ESM bundle text uses `import` / `export` statements which can't run
  // under a compiled function. Convert via Babel transform to CommonJS first.
  // `inputSourceMap` makes attribution possible: Babel composes the build's map
  // with its own, so a position in the CJS text maps back to
  // `src/…/useDevice.ts` rather than to a column in the emitted chunk.
  let cjsCode: string;
  try {
    const inputSourceMap = readSourceMap(entryFilename, bundleJs) ?? undefined;
    const entryCacheName = baseDir ? relative(baseDir, entryFilename) : basename(entryFilename);
    const transformed = transformModuleToCjs(bundleJs, entryFilename, inputSourceMap, {
      cacheKeyFilename: entryCacheName,
    });
    cjsCode = transformed.code;
    moduleMaps.set(entryFilename, toTraceMap(transformed.map));
  } catch (err) {
    throw new Error(
      `Failed to transform bundle to CJS: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Resolve bundle `require(...)` per `src/adapters/hostPeers.ts`:
  // - `pinned-react` (`react`): worker's React so context/element identity match.
  // - `pinned-vue` (`vue`, `@vue/runtime-dom`, `@vue/runtime-core`): worker's
  //   single Vue instance, because vnode markers (`Fragment`, `Text`, ...) use
  //   plain `Symbol()` (not `Symbol.for()`), so two copies cannot interop.
  // - `shim` (`next/*`): inert Node shims from `peerShims.ts`.
  // - Everything else (including stateless `@vue/shared`): falls through to
  //   `cjsRequire` (kept in sync by `scripts/check-peer-parity.ts`).
  const requireShim = (id: string): unknown => {
    // Relative specifiers are the bundle's own chunks, not peers; load them
    // from `baseDir` instead of falling through to `cjsRequire`.
    if (id.startsWith('.')) {
      if (!baseDir) {
        throw new Error(
          `Bundle imports the relative chunk "${id}", but the harness was given bundle TEXT with ` +
            `no directory to resolve it against. That is the published-URL path, where chunks are ` +
            `served over HTTP rather than read from disk.`,
        );
      }
      return loadChunk(id, baseDir);
    }
    if (framework === 'vue') {
      if (id === 'vue' || id === '@vue/runtime-dom' || id === '@vue/runtime-core') {
        return vueRuntime;
      }
    }
    if (id === 'react') return React;
    const nextShim = resolveNextShim(id, React);
    if (nextShim !== undefined) return nextShim;
    // Injected peer table for the CLI's self-contained bundle (no `node_modules`
    // beside it). Absent for the worker, which falls through to `cjsRequire`.
    if (peerResolve) {
      const injected = peerResolve(id);
      if (injected !== undefined) return injected;
    }
    try {
      return cjsRequire(id);
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Bundle imports "${id}" but the worker's node_modules does not provide it. ` +
          `Add it as a direct dependency of services/journey-worker (and to ` +
          `HOST_PEERS in src/adapters/hostPeers.ts so the parity guard tracks it), ` +
          `or have the DS remove components that depend on it. (require error: ${cause})`,
      );
    }
  };

  // Forward jsdom DOM globals as bare identifiers (derived in `realmGlobals.ts`
  // via `globals.browser ∩ Object.getOwnPropertyNames(realm)` minus deny-list).
  // Must run BEFORE `browserShims` are installed onto `realm`, or shimmed
  // browser globals would appear in both lists and cause a strict-mode
  // duplicate-parameter `SyntaxError`.
  const forwarded = resolveForwardedGlobals(realm);
  if (forwarded.unbindable.length > 0) {
    log.warn('render harness: realm globals skipped (not bindable as identifiers)', {
      names: forwarded.unbindable,
    });
  }

  // Inert shims for browser APIs missing from jsdom 25.x that component
  // libraries touch at module scope or in `setup()` during SSR. Deliberately
  // inert (no layout exists in jsdom; `CSS.supports` returns `false` so
  // libraries take their conservative fallback).
  class InertObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): unknown[] {
      return [];
    }
  }
  const browserShims: Record<string, unknown> = {
    CSS: {
      supports: () => false,
      escape: (value: string) => String(value).replace(/[^\w-]/g, (c) => `\\${c}`),
    },
    ResizeObserver: InertObserver,
    IntersectionObserver: InertObserver,
    matchMedia: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
    // Overlay/positioning code (menus, dialogs, tooltips) reads the visual
    // viewport to decide where to place itself. Zeroed rather than guessed:
    // this pass has no viewport, and a made-up one would place things
    // according to a window that doesn't exist.
    visualViewport: {
      width: 0,
      height: 0,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    // Text-measuring code creates one when it loads. `getContext` returns
    // null, as jsdom's own `<canvas>` does without the `canvas` package, so
    // code written for a missing context takes that path.
    OffscreenCanvas: class OffscreenCanvas {
      width: number;
      height: number;
      constructor(width = 0, height = 0) {
        this.width = width;
        this.height = height;
      }
      getContext(): null {
        return null;
      }
    },
  };
  // Fill only missing globals, installing on both `realm` and function scope
  // so both bare `ResizeObserver` and `window.ResizeObserver` resolve.
  // `scripts/check-realm-globals.ts` verifies jsdom still lacks each shim.
  const shimNames = Object.keys(browserShims).filter((name) => realm[name] == null);
  for (const name of shimNames) {
    realm[name] = browserShims[name];
    const win = realm.window as Record<string, unknown> | undefined;
    if (win && win !== realm) win[name] = browserShims[name];
  }

  // Shims first, then the derived forwards. `resolveForwardedGlobals` ran
  // before the shims were installed, so the two sets are disjoint by
  // construction. The Set guards against a future edit reordering them,
  // since the failure mode is a SyntaxError on every design system rather than
  // anything subtle.
  const injectedNames = [...new Set([...shimNames, ...forwarded.names])];
  // Values snapshotted once, alongside the names. `evalModule` runs per chunk
  // (128 on a real code-split design system), and re-reading per call would let
  // a chunk observe a different global set than the entry did.
  const injectedValues = injectedNames.map((name) => realm[name]);

  // `import.meta` is rewritten to this identifier by `importMetaPlugin`.
  injectedNames.push(IMPORT_META_BINDING);
  injectedValues.push(importMetaValue(baseDir));

  // Shadow deny-listed globals (`fetch`, `WebSocket`, etc.) to `undefined` as
  // function parameters: `compileFunction` runs in the worker's Node context,
  // so omitting a parameter would let bare references reach Node's globals.
  for (const name of forwarded.shadowed) {
    if (injectedNames.includes(name)) continue;
    injectedNames.push(name);
    injectedValues.push(undefined);
  }

  for (const [name, value] of Object.entries(carried)) {
    if (injectedNames.includes(name)) continue;
    injectedNames.push(name);
    injectedValues.push(value);
    realm[name] = value;
  }

  /**
   * Evaluate one module body with the same globals the entry gets. A function
   * declaration so `requireShim`, defined above, can call it: chunks are only
   * ever loaded during the entry's evaluation, by which point `injectedNames`
   * is assigned.
   */
  function evalModule(
    code: string,
    exp: Record<string, unknown>,
    mod: { exports: unknown },
    req: (id: string) => unknown,
    /**
     * Path this module was read from. `vm.compileFunction` stamps it onto
     * every stack frame the module produces. `new Function` reported
     * `<anonymous>` at a line offset by its own wrapper, which left a
     * module-evaluation throw unattributable. Otherwise it has the same
     * current-context semantics as `new Function`.
     */
    filename: string,
  ): void {
    // A module may declare its own top-level binding with the name of a
    // forwarded global, as Vue's runtime does with `const Text`. A parameter
    // of the same name makes that a SyntaxError, though in a browser the
    // module's own binding simply shadows the global. Compiling runs none of
    // the module's code, so drop the clashing name and compile again.
    const names = [...injectedNames];
    const values = [...injectedValues];
    let fn: (...args: unknown[]) => void;
    for (;;) {
      try {
        fn = compileFunction(
          code,
          ['exports', 'module', 'require', 'window', 'document', 'globalThis', ...names],
          { filename },
        ) as (...args: unknown[]) => void;
        break;
      } catch (err) {
        const clash = err instanceof SyntaxError ? /Identifier '([^']+)' has already been declared/.exec(err.message) : null;
        const at = clash ? names.indexOf(clash[1]) : -1;
        if (at < 0) throw err;
        names.splice(at, 1);
        values.splice(at, 1);
      }
    }
    fn(exp, mod, req, realm.window ?? realm, realm.document, realm, ...values);
  }

  /**
   * Load a sibling chunk, once, in the same realm as the entry.
   *
   * Cached by resolved path, and the cache entry is populated before the body
   * runs: chunks import each other, frequently in cycles, and a cache written
   * afterwards recurses forever.
   */
  function loadChunk(id: string, fromDir: string): Record<string, unknown> {
    const abs = resolvePath(fromDir, id);
    const cached = chunkCache.get(abs);
    if (cached) return cached;
    const chunkExports: Record<string, unknown> = {};
    const chunkModule: { exports: unknown } = { exports: chunkExports };
    chunkCache.set(abs, chunkExports);
    let chunkCjs: string;
    try {
      const chunkSrc = readFileSync(abs, 'utf8');
      const inputSourceMap = readSourceMap(abs, chunkSrc) ?? undefined;
      const chunkCacheName = baseDir ? relative(baseDir, abs) : basename(abs);
      const transformed = transformModuleToCjs(chunkSrc, abs, inputSourceMap, {
        cacheKeyFilename: chunkCacheName,
      });
      chunkCjs = transformed.code;
      moduleMaps.set(abs, toTraceMap(transformed.map));
    } catch (err) {
      throw new Error(
        `Failed to transform bundle chunk ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const chunkDir = dirname(abs);
    // A chunk throwing while its body evaluates is the same failure class as
    // the entry throwing, and it must be reported as one. Babel's CJS output
    // turns `import('./x')` into a deferred `require`, so a lazy chunk
    // evaluates during a component's mount, where, untagged, it read as an
    // ordinary render error against whichever component happened to pull it
    // in first.
    try {
      evalModule(
        chunkCjs,
        chunkExports,
        chunkModule,
        (spec: string) =>
          spec.startsWith('.') ? loadChunk(spec, chunkDir) : requireShim(spec),
        abs,
      );
    } catch (err) {
      throw asBundleEvalError(err, moduleMaps, baseDir);
    }
    // A chunk that replaced `module.exports` wholesale needs its cache entry
    // repointed: callers already hold the original object.
    if (chunkModule.exports !== chunkExports) {
      const replaced = chunkModule.exports as Record<string, unknown>;
      chunkCache.set(abs, replaced);
      return replaced;
    }
    return chunkExports;
  }

  try {
    evalModule(cjsCode, exportsObj, moduleObj, requireShim, entryFilename);
  } catch (err) {
    // Keep the original stack. A bundle-level throw fails every component in
    // the run from one shared cause, and the only thing that says which cause
    // is the frame inside the bundle where it threw. `Cannot read properties
    // of undefined (reading 'defineComponent')` names neither the design
    // system nor the module. Replacing the error wholesale threw that away and
    // left the agent with a message it could not act on.
    const wrapped = asBundleEvalError(err, moduleMaps, baseDir);
    wrapped.realm = realm;
    throw wrapped;
  }

  // Some bundles assign exports to `module.exports` (replaces the object);
  // others mutate `exports`. Merge both, prefer module.exports if it
  // looks like a populated object distinct from the original.
  const final =
    moduleObj.exports && moduleObj.exports !== exportsObj
      ? (moduleObj.exports as Record<string, unknown>)
      : exportsObj;
  // The realm goes back with the scope so a caller can ask what the bundle put
  // on the global object while it was evaluating. `evalModule` passes `realm` as
  // `globalThis` and `realm.window` as `window`, so a library footer like
  // Prism's `global.Prism = Prism` lands here. That is the only way to tell a
  // genuinely missing name from one the bundle supplies at runtime. See
  // `dsImport/freeIdentifiers.ts`.
  const runtime =
    framework === 'react' && baseDir ? loadOwnReactRuntime(baseDir, loadChunk) : undefined;
  const ownVue = framework === 'vue' && baseDir ? loadOwnVueRuntime(baseDir, loadChunk) : undefined;
  return { scope: final, realm, runtime, vueRuntime: ownVue };
}

/**
 * The bundle's own Vue, when it ships one under `peers/`. `undefined` means the
 * bundle imports Vue as a bare specifier and renders with the worker's Vue.
 */
function loadOwnVueRuntime(
  baseDir: string,
  loadChunk: (id: string, fromDir: string) => Record<string, unknown>,
): VueRuntime | undefined {
  const has = (file: string) => existsSync(join(baseDir, 'peers', file));
  if (!has('vue.js') || !has('vue__server-renderer.js')) return undefined;
  const ownVue = loadChunk('./peers/vue.js', baseDir) as unknown as VueRuntime['Vue'];
  const server = loadChunk('./peers/vue__server-renderer.js', baseDir) as {
    renderToString?: VueRuntime['renderToString'];
  };
  if (typeof ownVue.createSSRApp !== 'function' || typeof server.renderToString !== 'function') return undefined;
  return { Vue: ownVue, renderToString: server.renderToString };
}

/** Default export of a chunk compiled to CommonJS, or the chunk itself. */
function interopDefault(mod: Record<string, unknown>): Record<string, unknown> {
  return (mod.default as Record<string, unknown> | undefined) ?? mod;
}

/**
 * The bundle's own React, when it ships one under `peers/`. Built by the build
 * driver (`services/build-driver/src/peers.ts`). `undefined` means the bundle
 * imports React as a bare specifier and renders with the worker's React.
 */
function loadOwnReactRuntime(
  baseDir: string,
  loadChunk: (id: string, fromDir: string) => Record<string, unknown>,
): ReactRuntime | undefined {
  const has = (file: string) => existsSync(join(baseDir, 'peers', file));
  if (!has('react.js') || !has('react-dom__server.js')) return undefined;
  const ownReact = interopDefault(loadChunk('./peers/react.js', baseDir)) as unknown as typeof React;
  const server = loadChunk('./peers/react-dom__server.js', baseDir) as {
    renderToStaticMarkup?: (element: React.ReactElement) => string;
  };
  const render = server.renderToStaticMarkup ?? interopDefault(server).renderToStaticMarkup;
  if (typeof render !== 'function') return undefined;

  const providers: ((el: React.ReactElement) => React.ReactElement)[] = [];
  if (has('react-router-dom.js')) {
    const { MemoryRouter } = loadChunk('./peers/react-router-dom.js', baseDir) as {
      MemoryRouter?: React.ElementType;
    };
    if (MemoryRouter) providers.push((el) => ownReact.createElement(MemoryRouter, null, el));
  }
  if (has('wouter.js') && has('wouter__memory-location.js')) {
    const { Router } = loadChunk('./peers/wouter.js', baseDir) as { Router?: React.ElementType };
    const { memoryLocation } = loadChunk('./peers/wouter__memory-location.js', baseDir) as {
      memoryLocation?: (opts: { path: string }) => { hook: unknown };
    };
    if (Router && memoryLocation) {
      const hook = memoryLocation({ path: '/' }).hook;
      providers.push((el) => ownReact.createElement(Router, { hook }, el));
    }
  }
  return {
    React: ownReact,
    renderToStaticMarkup: render as ReactRuntime['renderToStaticMarkup'],
    // Innermost first, matching the canvas: wouter inside react-router.
    wrapRouter: (el) => providers.reduceRight((acc, wrap) => wrap(acc), el),
  };
}
