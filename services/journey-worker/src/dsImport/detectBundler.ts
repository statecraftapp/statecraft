// Detect whether a repository (or monorepo subpackage) uses one of the repo
// bundlers supported by Statecraft's native build driver (`build.bundler`),
// and whether its declared/installed version meets the driver's minimum
// version requirement.
//
// Supported values match `BundlerChoice::REPO_BUNDLERS` in
// `daemon/core/src/importer/native_build.rs` and the adapters in
// `services/build-driver/src/adapters/`. When no supported bundler is found
// (e.g. pure `tsc`/`swc` library, Vite < 4, Webpack < 5, Next.js < 15, or a
// bundler needing a config file that isn't present), returns `null` so
// dsImport cleanly falls back to the legacy built-in bundler.

import { promises as fs } from 'node:fs';
import path from 'node:path';

export const REPO_BUNDLERS = [
  'nextjs',
  'nuxt',
  'astro',
  'rsbuild',
  'vite',
  'rspack',
  'webpack',
  'tsdown',
  'tsup',
  'rollup',
] as const;

export type RepoBundler = (typeof REPO_BUNDLERS)[number];

export interface DetectedRepoBundler {
  bundler: RepoBundler;
  /**
   * Repo-relative path to the detected bundler config file, when present and
   * needed (always populated for bundlers that require `build.bundlerConfig`
   * such as webpack, rspack, rollup, tsup, tsdown, and when detected in a
   * subdirectory).
   */
  bundlerConfig?: string;
  /**
   * Repo-relative directory containing the bundler config, when detected in a
   * subdirectory rather than the repo root.
   */
  bundlerRoot?: string;
  /** Installed or declared version string (for diagnostics and prompts). */
  detectedVersion?: string;
}

export function isRepoBundler(value: string | undefined): value is RepoBundler {
  return value !== undefined && (REPO_BUNDLERS as readonly string[]).includes(value);
}

interface BundlerSpec {
  bundler: RepoBundler;
  /** Package name in `dependencies` / `devDependencies`. */
  pkg: string;
  /**
   * Minimum major version accepted by `services/build-driver/src/adapters/`.
   * `null` means no major-version floor.
   */
  minMajor: number | null;
  /** Config file basenames (without extension) to probe in the target dir. */
  configStems: readonly string[];
  configExts: readonly string[];
  /**
   * Mirrors `BundlerChoice::needs_config_file` in `native_build.rs`: when true,
   * the daemon rejects `build.bundler` without `build.bundlerConfig`, so we
   * only select this bundler when a config file actually exists on disk.
   */
  needsConfigFile: boolean;
}

const JS_TS_EXTS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'] as const;
const JS_TS_JSON_EXTS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'] as const;

// Ordered from highest-level meta-frameworks to lower-level bundlers so a
// Next.js repo with `webpack` or a Nuxt/Astro repo with `vite` in devDeps
// resolves to its meta-framework, and Vite resolves before Rollup.
const BUNDLER_SPECS: readonly BundlerSpec[] = [
  {
    bundler: 'nextjs',
    pkg: 'next',
    minMajor: 15,
    configStems: ['next.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: false,
  },
  {
    bundler: 'nuxt',
    pkg: 'nuxt',
    minMajor: 3,
    configStems: ['nuxt.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: false,
  },
  {
    bundler: 'astro',
    pkg: 'astro',
    minMajor: null,
    configStems: ['astro.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: false,
  },
  {
    bundler: 'rsbuild',
    pkg: '@rsbuild/core',
    minMajor: 1,
    configStems: ['rsbuild.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: false,
  },
  {
    bundler: 'vite',
    pkg: 'vite',
    minMajor: 4,
    configStems: ['vite.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: false,
  },
  {
    bundler: 'rspack',
    pkg: '@rspack/core',
    minMajor: 1,
    configStems: ['rspack.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: true,
  },
  {
    bundler: 'webpack',
    pkg: 'webpack',
    minMajor: 5,
    configStems: ['webpack.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: true,
  },
  {
    bundler: 'tsdown',
    pkg: 'tsdown',
    minMajor: null,
    configStems: ['tsdown.config'],
    configExts: JS_TS_JSON_EXTS,
    needsConfigFile: true,
  },
  {
    bundler: 'tsup',
    pkg: 'tsup',
    minMajor: 8,
    configStems: ['tsup.config'],
    configExts: JS_TS_JSON_EXTS,
    needsConfigFile: true,
  },
  {
    bundler: 'rollup',
    pkg: 'rollup',
    minMajor: 3,
    configStems: ['rollup.config'],
    configExts: JS_TS_EXTS,
    needsConfigFile: true,
  },
];

/**
 * Parse the minimum major version implied by a package.json version range
 * (e.g. `"^5.4.0"` → `5`, `"~3.2.7"` → `3`, `"<4.0.0"` → `3`). Returns `null`
 * for non-semver ranges like `"latest"`, `"*"`, `"workspace:*"`, `"catalog:"`.
 */
export function parseMinMajor(range: string): number | null {
  let cleaned = range.trim();
  if (!cleaned) return null;

  // Unwrap npm alias syntax: `npm:vite@^5.0.0` -> `^5.0.0`.
  const aliasMatch = /^npm:[^@]+@(.+)$/.exec(cleaned);
  if (aliasMatch) cleaned = aliasMatch[1].trim();

  if (
    cleaned === '*' ||
    cleaned === 'latest' ||
    cleaned === 'next' ||
    cleaned === 'canary' ||
    cleaned === 'rc' ||
    cleaned === 'beta' ||
    cleaned === 'alpha' ||
    cleaned.startsWith('workspace:') ||
    cleaned.startsWith('catalog:') ||
    cleaned.startsWith('file:') ||
    cleaned.startsWith('link:') ||
    cleaned.startsWith('github:') ||
    cleaned.startsWith('git+') ||
    cleaned.startsWith('http://') ||
    cleaned.startsWith('https://')
  ) {
    return null;
  }

  // Strictly less than (`<4` or `<4.0.0`) caps the major at N - 1.
  const ltMatch = /^<\s*(\d+)/.exec(cleaned);
  if (ltMatch) return Math.max(0, Number(ltMatch[1]) - 1);

  const numMatch = /(\d+)/.exec(cleaned);
  return numMatch ? Number(numMatch[1]) : null;
}

async function readPkgDeps(dir: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const out: Record<string, string> = {};
    // Only inspect dependencies and devDependencies — never peerDependencies,
    // because a component library often declares `"next": ">=14"` or
    // `"vite": ">=4"` as a peer without being built by it.
    for (const source of [pkg.devDependencies, pkg.dependencies]) {
      if (!source || typeof source !== 'object') continue;
      for (const [k, v] of Object.entries(source)) {
        if (typeof v === 'string') out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function readInstalledVersion(dirs: string[], pkgName: string): Promise<string | null> {
  const pkgSegments = pkgName.split('/');
  for (const dir of dirs) {
    try {
      const pkgJsonPath = path.join(dir, 'node_modules', ...pkgSegments, 'package.json');
      const raw = await fs.readFile(pkgJsonPath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // not installed here
    }
  }
  return null;
}

async function findConfigFile(
  searchDir: string,
  repoRoot: string,
  spec: BundlerSpec,
): Promise<string | null> {
  for (const stem of spec.configStems) {
    for (const ext of spec.configExts) {
      const candidate = path.join(searchDir, `${stem}${ext}`);
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) {
          return path.relative(repoRoot, candidate).split(path.sep).join('/');
        }
      } catch {
        // does not exist
      }
    }
  }
  return null;
}

function normalizeSubDir(subDir?: string): string | undefined {
  if (!subDir) return undefined;
  const trimmed = subDir.trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (!trimmed || trimmed === '.') return undefined;
  return trimmed;
}

/**
 * Inspect `repoRoot` (or `opts.subDir` inside it) for a supported repo bundler.
 *
 * Two-pass selection:
 *   1. Prefer a bundler whose package is declared (meeting `minMajor`) AND has
 *      a matching config file on disk. This prevents a repo with
 *      `webpack.config.js` + `webpack@^5` that also has `vite` as a test dep
 *      (no `vite.config.*`) from falsely picking `vite`.
 *   2. Fall back to a bundler that does not require a config file (`nextjs`,
 *      `nuxt`, `astro`, `rsbuild`, `vite`) whose package is declared and meets
 *      `minMajor`.
 */
export async function detectRepoBundler(
  repoRoot: string,
  opts?: { subDir?: string },
): Promise<DetectedRepoBundler | null> {
  const subDirRel = normalizeSubDir(opts?.subDir);
  const searchDir = subDirRel ? path.resolve(repoRoot, subDirRel) : repoRoot;
  const nodeModulesDirs = searchDir === repoRoot ? [repoRoot] : [searchDir, repoRoot];

  const localDeps = await readPkgDeps(searchDir);
  const rootDeps = searchDir === repoRoot ? {} : await readPkgDeps(repoRoot);
  const mergedDeps: Record<string, string> = { ...rootDeps, ...localDeps };

  interface Candidate {
    spec: BundlerSpec;
    configFile: string | null;
    version: string;
  }

  const eligible: Candidate[] = [];
  for (const spec of BUNDLER_SPECS) {
    const declaredRange = mergedDeps[spec.pkg];
    if (!declaredRange) continue;

    const installedVersion = await readInstalledVersion(nodeModulesDirs, spec.pkg);
    const versionStr = installedVersion ?? declaredRange;
    const major = parseMinMajor(versionStr);
    if (spec.minMajor !== null && major !== null && major < spec.minMajor) {
      continue;
    }

    const configFile = await findConfigFile(searchDir, repoRoot, spec);
    if (spec.needsConfigFile && !configFile) {
      continue;
    }

    eligible.push({ spec, configFile, version: versionStr });
  }

  // Pass 1: config-file-backed bundlers first (in priority order).
  const withConfig = eligible.find((c) => c.configFile !== null);
  const picked = withConfig ?? eligible.find((c) => !c.spec.needsConfigFile);
  if (!picked) return null;

  return {
    bundler: picked.spec.bundler,
    ...(picked.configFile && (picked.spec.needsConfigFile || subDirRel)
      ? { bundlerConfig: picked.configFile }
      : {}),
    ...(subDirRel ? { bundlerRoot: subDirRel } : {}),
    detectedVersion: picked.version,
  };
}
