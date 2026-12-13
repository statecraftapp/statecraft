// Shared packages the build provides to the frame, so frames run the app's own
// React instead of Statecraft's own copy.
//
// For each package the repo has installed, the driver adds an entry
// `peers/<name>.js` that re-exports it. The bundle and these entries share one
// chunk graph, so a frame that maps `react` to `peers/react.js` gets the same
// React instance the components use.

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_VUE_VERSION, HOST_PEERS } from '../../../src/adapters/hostPeers';
import { peerFileStem } from './entry';
import { findPackageDir, majorOf, readPackageJson, resolveBrowserEntry, resolveNodeEntry } from './resolvePackage';

/**
 * Specifiers the bundle may provide to a React frame: every React host peer
 * the canvas maps (`HOST_PEERS.react` in `src/adapters/hostPeers.ts`), except
 * the Next.js shims, which stay external. The driver provides each one the
 * repo has installed.
 *
 * `react-dom/server` is added for the render check, which renders each
 * component with the bundle's own React (services/journey-worker/src/renderHarness.ts).
 */
export const REACT_PEER_CANDIDATES = [
  ...HOST_PEERS.react.filter((p) => p.workerResolver !== 'shim').map((p) => p.specifier),
  'react-dom/server',
];

/** Specifiers the canvas serves its own shims for. They must stay bare imports. */
export const REACT_SHIM_EXTERNALS = HOST_PEERS.react
  .filter((p) => p.workerResolver === 'shim')
  .map((p) => p.specifier);

function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * Specifiers the bundle may provide to a Vue frame, with the module each
 * facade re-exports.
 *
 * Frames compile their templates in the browser, so `vue` points at Vue's full
 * build, which adds the template compiler. That build re-exports
 * `@vue/runtime-dom`, the same module the runtime-only `vue` the components
 * import uses, so frames and components share one Vue.
 *
 * `vue/server-renderer` is for the render check, which renders each component
 * with the bundle's own Vue (services/journey-worker/src/vueRender.ts).
 */
export const VUE_PEER_TARGETS: ReadonlyMap<string, string> = new Map([
  ['vue', 'vue/dist/vue.esm-bundler.js'],
  ['vue/server-renderer', 'vue/server-renderer'],
]);

export interface PeerPlan {
  framework: 'react' | 'vue';
  /** Specifier to the absolute facade file path. */
  facades: Map<string, string>;
  /** Specifier to the module its facade re-exports, when that differs from the specifier. */
  targets: Map<string, string>;
  /** Installed React major version, or 0 when React is missing. Vue plans use the Vue major. */
  reactMajor: number;
}

/**
 * Decide which peers this build provides. React 18 or later is required,
 * because the frame runtime uses `createRoot`.
 */
export function planPeers(
  configRoot: string,
  scratch: string,
  opts: { live?: boolean; framework?: 'react' | 'vue' } = {},
): PeerPlan {
  if (opts.framework === 'vue') return planVuePeers(configRoot, scratch, opts);
  const facades = new Map<string, string>();
  const targets = new Map<string, string>();
  const reactDir = findPackageDir('react', configRoot);
  const reactMajor = reactDir ? majorOf(String(readPackageJson(reactDir).version ?? '0')) : 0;
  if (reactMajor < 18) return { framework: 'react', facades, targets, reactMajor };
  if (!findPackageDir('react-dom', configRoot)) return { framework: 'react', facades, targets, reactMajor };

  const dir = path.join(scratch, 'peers');
  mkdirSync(dir, { recursive: true });
  for (const specifier of REACT_PEER_CANDIDATES) {
    // Only the render check of a published build uses `react-dom/server`.
    // Leaving it out of live builds makes each rebuild faster.
    if (opts.live && specifier === 'react-dom/server') continue;
    if (!findPackageDir(packageName(specifier), configRoot)) continue;
    const file = path.join(dir, `${peerFileStem(specifier)}.js`);
    // The plugin below replaces this content at build time.
    writeFileSync(file, `export * from ${JSON.stringify(specifier)};\n`);
    facades.set(specifier, file);
  }
  return { framework: 'react', facades, targets, reactMajor };
}

/** Vue 3 is required, because the frame runtime uses `createApp`. */
function planVuePeers(configRoot: string, scratch: string, opts: { live?: boolean }): PeerPlan {
  const facades = new Map<string, string>();
  const targets = new Map<string, string>();
  const vueDir = findPackageDir('vue', configRoot);
  const vueMajor = vueDir ? majorOf(String(readPackageJson(vueDir).version ?? '0')) : 0;
  if (vueMajor < 3) return { framework: 'vue', facades, targets, reactMajor: vueMajor };
  const dir = path.join(scratch, 'peers');
  mkdirSync(dir, { recursive: true });
  for (const [specifier, target] of VUE_PEER_TARGETS) {
    if (opts.live && specifier === 'vue/server-renderer') continue;
    const file = path.join(dir, `${peerFileStem(specifier)}.js`);
    // Vue ships ES modules, so `export *` passes every name on.
    writeFileSync(file, `export * from ${JSON.stringify(target)};\n`);
    facades.set(specifier, file);
    targets.set(specifier, target);
  }
  return { framework: 'vue', facades, targets, reactMajor: vueMajor };
}

/**
 * The warning for a build whose frames cannot use the repo's own React or Vue,
 * or `null` when they can.
 */
export function ownRuntimeWarning(plan: PeerPlan): { code: string; message: string } | null {
  if (plan.facades.size > 0) return null;
  if (plan.framework === 'vue') {
    return {
      code: 'own_vue_unavailable',
      message:
        plan.reactMajor > 0
          ? `This repo uses Vue ${plan.reactMajor}. Frames need Vue 3 to use the repo's own Vue, so they use Statecraft's own copy of Vue ${DEFAULT_VUE_VERSION}.`
          : `Statecraft could not find Vue in this repo, so frames use Statecraft's own copy of Vue ${DEFAULT_VUE_VERSION}.`,
    };
  }
  return {
    code: 'own_react_unavailable',
    message:
      plan.reactMajor > 0
        ? `This repo uses React ${plan.reactMajor}. Frames need React 18 or later to use the repo's own React, so they use Statecraft's own copy of React 18.3.1.`
        : "Statecraft could not find React in this repo, so frames use Statecraft's own copy of React 18.3.1.",
  };
}

/** Real path, so `/tmp` and `/private/tmp` on macOS compare equal. */
function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * Vite or Rollup plugin that resolves each facade's package the same way the
 * app's own code does, and writes out its export names explicitly. `export *` cannot
 * re-export the names of a CommonJS package such as React.
 */
export function peerFacadePlugin(plan: PeerPlan, configRoot: string) {
  const byFile = new Map<string, string>();
  // Vue facades are ES modules already, written by `planVuePeers`.
  if (plan.framework === 'react') for (const [spec, file] of plan.facades) byFile.set(realPath(file), spec);
  const importer = path.join(configRoot, '__statecraft_peer_importer__.js');

  return {
    name: 'statecraft:peer-facades',
    enforce: 'pre' as const,
    async load(this: PluginCtx, id: string) {
      const specifier = byFile.get(realPath(id.split('?')[0]));
      if (!specifier) return null;
      const resolved = await this.resolve(specifier, importer, { skipSelf: true });
      if (!resolved || resolved.external) {
        return `export * from ${JSON.stringify(specifier)};\n`;
      }
      // Rollup's CommonJS plugin marks the ids it wraps with a `\0` prefix and
      // a query. Node reads the file itself. The facade imports the package
      // by name, so the plugin wraps it again.
      const virtual = resolved.id.startsWith('\0');
      const nodeFile = resolved.id.replace(/^\0/, '').split('?')[0];
      const target = virtual ? specifier : resolved.id;
      let names: string[] = [];
      let hasDefault = false;
      try {
        const ns = (await import(pathToFileURL(nodeFile).href)) as Record<string, unknown>;
        names = Object.keys(ns).filter((k) => k !== 'default' && k !== '__esModule' && IDENT.test(k));
        hasDefault = 'default' in ns;
      } catch {
        return `export * from ${JSON.stringify(target)};\n`;
      }
      const lines: string[] = [];
      if (names.length > 0) lines.push(`export { ${names.join(', ')} } from ${JSON.stringify(target)};`);
      if (hasDefault) lines.push(`export { default } from ${JSON.stringify(target)};`);
      return `${lines.join('\n')}\n`;
    },
  };
}

interface PluginCtx {
  resolve(
    source: string,
    importer?: string,
    options?: { skipSelf?: boolean },
  ): Promise<{ id: string; external?: boolean | string } | null>;
}

/** A package's export names, read by importing it in Node. */
async function nodeExportNames(specifier: string, configRoot: string): Promise<{ names: string[]; hasDefault: boolean } | null> {
  const name = packageName(specifier);
  const pkgDir = findPackageDir(name, configRoot);
  if (!pkgDir) return null;
  try {
    const subpath = specifier === name ? '.' : `.${specifier.slice(name.length)}`;
    const ns = (await import(pathToFileURL(resolveNodeEntry(pkgDir, subpath)).href)) as Record<string, unknown>;
    return { names: Object.keys(ns).filter((k) => k !== 'default' && k !== '__esModule' && IDENT.test(k)), hasDefault: 'default' in ns };
  } catch {
    return null;
  }
}

/**
 * Write each facade with its export names listed, for bundlers that have no
 * plugin hook to do it at build time. The names come from Node's copy of the
 * package. A name the browser copy lacks is `undefined`, not a build error.
 */
export async function writeExplicitFacades(plan: PeerPlan, configRoot: string): Promise<void> {
  if (plan.framework !== 'react') return;
  for (const [specifier, file] of plan.facades) {
    const found = await nodeExportNames(specifier, configRoot);
    const spec = JSON.stringify(specifier);
    if (!found) {
      writeFileSync(file, `export * from ${spec};\n`);
      continue;
    }
    const lines = [`import * as ns from ${spec};`];
    if (found.names.length > 0) lines.push(`export const { ${found.names.join(', ')} } = ns;`);
    lines.push("const d = Reflect.get(ns, 'default');", 'export default d === undefined ? ns : d;');
    writeFileSync(file, `${lines.join('\n')}\n`);
  }
}

/**
 * Facade plugin for the dev server. Vite serves a pre-bundled, browser-only copy
 * of each package there, which Node cannot import to read its names. So read
 * the names from the package through Node, and leave the bare import for Vite
 * to rewrite.
 *
 * The names come from the file a browser build resolves, because Vite
 * pre-bundles that file. Node's own entry can export different names.
 * react-router-dom 7 points its `node` condition at a CommonJS file, which
 * Node imports with a `default` export. Its `import` condition is an ES module
 * with no default. A facade that re-exports `default` from Vite's copy is
 * refused by the browser: "does not provide an export named 'default'".
 */
export function devPeerFacadePlugin(plan: PeerPlan, configRoot: string) {
  const byFile = new Map<string, string>();
  if (plan.framework === 'react') for (const [spec, file] of plan.facades) byFile.set(realPath(file), spec);
  return {
    name: 'statecraft:peer-facades-dev',
    enforce: 'pre' as const,
    async load(id: string) {
      const specifier = byFile.get(realPath(id.split('?')[0]));
      if (!specifier) return null;
      const name = packageName(specifier);
      const pkgDir = findPackageDir(name, configRoot);
      let names: string[] = [];
      let hasDefault = false;
      try {
        if (!pkgDir) throw new Error('not installed');
        const subpath = specifier === name ? '.' : `.${specifier.slice(name.length)}`;
        const ns = (await import(pathToFileURL(resolveBrowserEntry(pkgDir, subpath)).href)) as Record<string, unknown>;
        names = Object.keys(ns).filter((k) => k !== 'default' && k !== '__esModule' && IDENT.test(k));
        hasDefault = 'default' in ns;
      } catch {
        return `export * from ${JSON.stringify(specifier)};\n`;
      }
      const lines: string[] = [];
      if (names.length > 0) lines.push(`export { ${names.join(', ')} } from ${JSON.stringify(specifier)};`);
      if (hasDefault) lines.push(`export { default } from ${JSON.stringify(specifier)};`);
      return `${lines.join('\n')}\n`;
    },
  };
}
