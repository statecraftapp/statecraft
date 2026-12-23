// The JSON the daemon sends on stdin, and the JSON the driver prints on its
// last line of stdout. Keep in step with `daemon/core/src/importer/native_build.rs`.

export type Framework = 'react' | 'vue';

export type BundlerId = 'vite' | 'webpack' | 'rspack' | 'rsbuild' | 'nextjs' | 'rollup' | 'tsup' | 'tsdown' | 'nuxt' | 'astro';

export interface InlineOrPath {
  /** Absolute path to a file in the repo. */
  path?: string;
  /** Inline module source from the manifest. */
  source?: string;
  /** File extension for inline source: `tsx`, `jsx`, `ts` or `vue`. */
  language?: string;
}

/** `build.classScanner` in statecraft.yaml. `config` is absolute. */
export interface ClassScanner {
  tool: 'tailwind4' | 'tailwind3' | 'unocss' | 'panda' | 'none';
  config?: string;
}

export interface DriverInput {
  /** Directory that holds `statecraft.yaml`. */
  repoRoot: string;
  /** Directory to search for the bundler config. */
  configRoot: string;
  /** Explicit bundler config file, absolute. */
  configFile?: string;
  /** Which configuration to use when the config file exports a list or an
   * object of configurations (`build.bundlerConfigIndex`): a position in the
   * list, or a key of the object. */
  configIndex?: number | string;
  /** `build.bundlerArgs`: extra arguments after the command Statecraft runs,
   * for configs that read `process.argv`. */
  bundlerArgs?: string[];
  /** Folder the install runs in (`install.installCwd`), absolute. In a
   * monorepo this is the workspace root. */
  installRoot?: string;
  /** `aliases` from the manifest. A `path` is absolute. A `source` is inline
   * module code, written to the scratch folder. */
  aliases?: { name: string; path?: string; source?: string }[];
  /** `build.classScanner`: the tool that finds class names in frames. */
  classScanner?: ClassScanner;
  /** The repo's bundler, named in `build.bundler`. */
  bundler: BundlerId;
  /** Scratch directory for generated files. The driver owns `<scratch>/dist`. */
  scratch: string;
  /** Where webpack and Rspack keep their cache. Outside the repo for a live build. */
  cacheDir?: string;
  framework: Framework;
  entry: InlineOrPath;
  frame?: InlineOrPath;
  frameInstall?: InlineOrPath;
  /**
   * Code that must run before any other module in the bundle, such as the
   * Nuxt config that Nuxt's modules read when imported. Set by adapters,
   * not by the manifest.
   */
  prelude?: string;
  /** Absolute paths of stylesheets the entry imports. Empty means detect them. */
  styles: string[];
  /** Specifiers that stay as bare imports for the frame import map. */
  externals: string[];
  /** Externals to use when the build cannot provide its own React. */
  fallbackExternals: string[];
  /** `KEY=VALUE` defines from the manifest. Values are JavaScript expressions. */
  defines: [string, string][];
  /** Names of the repo's bundler plugins to leave out (`build.pluginFilter.exclude`). */
  pluginExclude: string[];
  sourcemap?: boolean;
}

export interface DriverWarning {
  code: string;
  message: string;
}

export interface DriverSuccess {
  ok: true;
  bundler: BundlerId;
  bundlerVersion: string;
  configFile: string | null;
  /** Specifier to the path of its file under `dist/`. */
  peers: Record<string, string>;
  /** Stylesheets the entry imported, repo-relative. */
  styles: string[];
  droppedPlugins: string[];
  /** What the build changed or added, in a sentence each, for the build log. */
  notes: string[];
  warnings: DriverWarning[];
  /** Names of the plugins from the user's config that the build ran, when the adapter lists them. */
  plugins?: string[];
  /**
   * Absolute paths in the repo that this build's own process wrote, outside
   * the scratch folder. The daemon ignores watcher events for them, so a
   * plugin that writes into the repo does not start another build.
   */
  repoWrites?: string[];
}

export interface DriverFailure {
  ok: false;
  error: { title: string; detail: string; suggestion?: string };
  /** Warnings found before the build failed. One may name the fix. */
  warnings: DriverWarning[];
  /** Names of the plugins from the user's config, when the adapter read them before the failure. */
  plugins?: string[];
}

export type DriverResult = DriverSuccess | DriverFailure;

/** For a bundler below the version Statecraft supports. */
export const TOO_OLD_SUGGESTION =
  'Remove `build.bundler` from statecraft.yaml to build with Statecraft\'s own bundler, or upgrade the bundler in your repo.';

export class DriverError extends Error {
  constructor(
    public title: string,
    public detail: string,
    public suggestion?: string,
  ) {
    super(`${title}: ${detail}`);
  }
}
