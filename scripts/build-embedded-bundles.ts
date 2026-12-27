// Unified programmatic Vite builder and shared config factory for all five
// embedded Node bundles consumed by `daemon/core` via `include_str!`.
//
// Each `vite.<name>.config.ts` at the repo root is a thin wrapper calling
// `embeddedBundleConfig('<name>')`, so `npm run build:<name>` continues to
// work identically while all shared Node-bundle configuration lives here.
//
// CLI usage:
//   npx tsx scripts/build-embedded-bundles.ts                  # build all 5
//   npx tsx scripts/build-embedded-bundles.ts --only=<name>    # build one

import { build, type Plugin, type UserConfig } from 'vite';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, '..');
const workerDir = path.resolve(repoRoot, 'services/journey-worker');
const workerModules = path.join(workerDir, 'node_modules');

export type EmbeddedBundleName =
  | 'build-driver'
  | 'bundle-load-check'
  | 'state-validator'
  | 'validator'
  | 'render-check';

export interface EmbeddedBundleSpec {
  /** Short identifier (matches `--only=<name>` and `vite.<name>.config.ts`). */
  name: EmbeddedBundleName;
  /** Repo-relative entry file. */
  entry: string;
  /** Repo-relative output directory. */
  outDir: string;
  /** Output filename inside `outDir`. */
  fileName: string;
  /** Repo-relative path to the emitted `.mjs` file. */
  output: string;
  /** Vite build target. */
  target: 'node18' | 'node20';
  /** Use `services/journey-worker` as Vite `root` (for worker-only deps). */
  workerRoot?: boolean;
  /** Package names to pin directly into `services/journey-worker/node_modules`. */
  workerPinnedModules?: readonly string[];
  /** Custom `cacheDir` inside the worker (avoids shared `.vite` cache nondeterminism). */
  cacheDir?: string;
  /** Disable Vite `optimizeDeps` discovery (prevents non-deterministic rollup suffixes). */
  disableOptimizeDeps?: boolean;
  /** Override `resolve.mainFields` (e.g. omitting `browser` for jsdom). */
  mainFields?: string[];
  /** Externalize bare Node builtin names in addition to `node:*` specifiers. */
  externalizeBareBuiltins?: boolean;
  /** Extra Vite plugins for this bundle. */
  plugins?: Plugin[];
}

/**
 * jsdom's `XMLHttpRequest-impl.js` resolves its sync-worker file at module
 * scope:
 *
 *   const syncWorkerFile = require.resolve ? require.resolve("./xhr-sync-worker.js") : null;
 *
 * `require.resolve` survives the CJS→ESM conversion as a live call, so the
 * bundle threw `Cannot find module './xhr-sync-worker.js'` on import: the file
 * is a separate script jsdom spawns as a child process, and it is not in the
 * graph.
 *
 * Replacing the expression with `null` is what jsdom itself does when
 * `require.resolve` is absent, and it disables synchronous XHR only. Nothing
 * here reaches that: the harness renders server-side and deliberately withholds
 * `XMLHttpRequest` from the realm, because a render check must not reach the
 * network.
 */
const stripJsdomSyncWorker: Plugin = {
  name: 'statecraft:strip-jsdom-sync-worker',
  transform(code: string, id: string) {
    if (!id.includes('XMLHttpRequest-impl')) return null;
    const pattern =
      /require\.resolve\s*\?\s*require\.resolve\(["']\.\/xhr-sync-worker\.js["']\)\s*:\s*null|require\.resolve\(["']\.\/xhr-sync-worker\.js["']\)/g;
    if (!pattern.test(code)) {
      if (code.includes('xhr-sync-worker.js')) {
        throw new Error(
          `statecraft:strip-jsdom-sync-worker: unrecognized xhr-sync-worker.js reference in ${id}`,
        );
      }
      return null;
    }
    return { code: code.replace(pattern, 'null'), map: null };
  },
};

export const EMBEDDED_BUNDLES: readonly EmbeddedBundleSpec[] = [
  {
    name: 'build-driver',
    entry: 'services/build-driver/src/index.ts',
    outDir: 'daemon/core/src/build_driver_embedded',
    fileName: 'build_driver.mjs',
    output: 'daemon/core/src/build_driver_embedded/build_driver.mjs',
    target: 'node20',
  },
  {
    name: 'bundle-load-check',
    entry: 'services/journey-worker/scripts/bundleLoadCheck.ts',
    outDir: 'daemon/core/src/bundle_load_check_embedded',
    fileName: 'bundle_load_check.mjs',
    output: 'daemon/core/src/bundle_load_check_embedded/bundle_load_check.mjs',
    target: 'node18',
    workerRoot: true,
    // `@babel/parser` / `@babel/traverse` live only in the worker, and
    // `globals` is 16.x there vs 15.x at repo root (issue #275).
    workerPinnedModules: ['globals', '@babel/parser', '@babel/traverse'],
  },
  {
    name: 'state-validator',
    entry: 'scripts/validate-state.ts',
    outDir: 'daemon/core/src/state_validator_embedded',
    fileName: 'state_validator.mjs',
    output: 'daemon/core/src/state_validator_embedded/state_validator.mjs',
    target: 'node18',
  },
  {
    name: 'validator',
    entry: 'scripts/validate-design-system.ts',
    outDir: 'daemon/core/src/validator_embedded',
    fileName: 'validator.mjs',
    output: 'daemon/core/src/validator_embedded/validator.mjs',
    target: 'node18',
  },
  {
    name: 'render-check',
    entry: 'services/journey-worker/scripts/renderCheck.ts',
    outDir: 'daemon/core/src/render_check_embedded',
    fileName: 'render_check.mjs',
    output: 'daemon/core/src/render_check_embedded/render_check.mjs',
    target: 'node18',
    workerRoot: true,
    cacheDir: path.join(workerDir, 'node_modules/.vite-render-check'),
    disableOptimizeDeps: true,
    // Source-map packages exist in both root and worker node_modules; pinning
    // prevents non-deterministic rollup deduplication suffixes across builds.
    workerPinnedModules: [
      '@jridgewell/trace-mapping',
      '@jridgewell/sourcemap-codec',
      '@jridgewell/resolve-uri',
      '@jridgewell/gen-mapping',
    ],
    // `browser` is deliberately absent: jsdom's XHR path pulls a legacy
    // `browser`-field dependency that reads `window` at module scope.
    mainFields: ['module', 'jsnext:main', 'jsnext', 'main'],
    externalizeBareBuiltins: true,
    plugins: [stripJsdomSyncWorker],
  },
];

const BUNDLE_BY_NAME = new Map<EmbeddedBundleName, EmbeddedBundleSpec>(
  EMBEDDED_BUNDLES.map((spec) => [spec.name, spec]),
);

export function getEmbeddedBundleSpec(name: EmbeddedBundleName): EmbeddedBundleSpec {
  const spec = BUNDLE_BY_NAME.get(name);
  if (!spec) {
    throw new Error(
      `Unknown embedded bundle "${name}". Valid targets: ${EMBEDDED_BUNDLES.map((b) => b.name).join(', ')}`,
    );
  }
  return spec;
}

/**
 * Shared Vite library-mode config factory for an embedded Node bundle.
 */
export function embeddedBundleConfig(name: EmbeddedBundleName): UserConfig {
  const spec = getEmbeddedBundleSpec(name);

  const alias: Record<string, string> = {};
  for (const mod of spec.workerPinnedModules ?? []) {
    alias[mod] = path.join(workerModules, mod);
  }

  const external: Array<string | RegExp> = spec.externalizeBareBuiltins
    ? [/^node:/, ...builtinModules, ...builtinModules.map((m) => `node:${m}`)]
    : [/^node:/];

  const config: UserConfig = {
    ...(spec.workerRoot ? { root: workerDir } : {}),
    ...(spec.cacheDir ? { cacheDir: spec.cacheDir } : {}),
    plugins: spec.plugins ?? [],
    ...(spec.disableOptimizeDeps
      ? { optimizeDeps: { noDiscovery: true, include: [] } }
      : {}),
    publicDir: false,
    resolve: {
      // Prevent accidental pickup of the app's aliases.
      alias,
      ...(spec.mainFields ? { mainFields: spec.mainFields } : {}),
      // Every embedded bundle runs under `node`, not a browser (issue #270).
      conditions: ['node'],
    },
    build: {
      outDir: path.resolve(repoRoot, spec.outDir),
      emptyOutDir: false,
      minify: false,
      target: spec.target,
      sourcemap: false,
      lib: {
        entry: path.resolve(repoRoot, spec.entry),
        formats: ['es'],
        fileName: () => spec.fileName,
      },
      rollupOptions: {
        external,
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  };

  return config;
}

/**
 * Programmatically build a single embedded bundle using Vite's JS API.
 */
export async function buildEmbeddedBundle(
  name: EmbeddedBundleName,
  options?: { silent?: boolean },
): Promise<void> {
  const config = embeddedBundleConfig(name);
  await build({
    configFile: false,
    ...(options?.silent ? { logLevel: 'silent' } : {}),
    ...config,
  });
}

/**
 * Programmatically build the specified embedded bundles (or all 5 if omitted).
 */
export async function buildEmbeddedBundles(
  names?: readonly EmbeddedBundleName[],
  options?: { silent?: boolean },
): Promise<void> {
  const targets = names ?? EMBEDDED_BUNDLES.map((b) => b.name);
  for (const name of targets) {
    await buildEmbeddedBundle(name, options);
  }
}

function parseOnlyArg(argv: string[]): EmbeddedBundleName | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--only=')) {
      const value = arg.slice('--only='.length) as EmbeddedBundleName;
      getEmbeddedBundleSpec(value);
      return value;
    }
    if (arg === '--only' && i + 1 < argv.length) {
      const value = argv[i + 1] as EmbeddedBundleName;
      getEmbeddedBundleSpec(value);
      return value;
    }
  }
  return undefined;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const only = parseOnlyArg(process.argv.slice(2));
  await buildEmbeddedBundles(only ? [only] : undefined);
}
