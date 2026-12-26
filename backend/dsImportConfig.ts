import { v } from '../server/runtime/values';

// Shared validator for `proposedConfig` (used by `runFields.ts` and
// `designSystemImports.ts`). All fields are optional for partial patches.
// Keep aligned with `ProposedConfigPatch` (`services/journey-worker/src/backendClient.ts`),
// `propose_config` (`services/journey-worker/src/dsImport/tools.ts`), and
// `dsImport/manifest.ts`.
export const proposedConfigFields = {
  framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  name: v.optional(v.string()),
  // System-level design docs (Markdown) rendered into the manifest's `docs:` block.
  docs: v.optional(v.string()),
  slug: v.optional(v.string()),
  entry: v.optional(v.string()),
  // Inline entry module source when the repo has no barrel. Mutually exclusive with `entry`.
  entrySource: v.optional(v.string()),
  installCwd: v.optional(v.string()),
  // Package manager (`npm`, `yarn`, `pnpm`, `bun`), optionally pinned with `@<version>`.
  packageManager: v.optional(v.string()),
  installCommand: v.optional(v.string()),
  skipInstall: v.optional(v.boolean()),
  // Run install lifecycle scripts (postinstall etc.). Off by default.
  runInstallScripts: v.optional(v.boolean()),
  // Shell command run after install, before vite build (monorepos).
  workspaceBuildCommand: v.optional(v.string()),
  // Declared verification command (`install.verifyCommand`) for code handoffs.
  verifyCommand: v.optional(v.string()),
  // Declared Node version (`node.version`) and version manager (`node.manager`).
  nodeVersion: v.optional(v.string()),
  nodeManager: v.optional(
    v.union(v.literal('nvm'), v.literal('fnm'), v.literal('volta')),
  ),
  // Scope -> registry URL (`default`/`*` sets the base).
  registry: v.optional(v.record(v.string(), v.string())),
  tailwindMode: v.optional(
    v.union(v.literal('v3'), v.literal('v4'), v.literal('none')),
  ),
  tailwindGlobalsCss: v.optional(v.array(v.string())),
  tailwindConfig: v.optional(v.string()),
  // Extra Tailwind `content` globs appended via a wrapper config (for empty/preset-only configs).
  tailwindContent: v.optional(v.array(v.string())),
  cssEngine: v.optional(
    v.union(
      v.literal('vanilla-extract'),
      v.literal('linaria'),
      v.literal('pigment-css'),
      v.literal('stylex'),
      v.literal('compiled'),
      v.literal('macaron'),
      v.literal('panda'),
    ),
  ),
  pandaConfig: v.optional(v.string()),
  resolveConditions: v.optional(v.array(v.string())),
  // Vite `resolve.alias` entries (`aliases:`): `path` (repo-relative) XOR `source` (inline module).
  aliases: v.optional(
    v.array(
      v.object({
        name: v.string(),
        path: v.optional(v.string()),
        source: v.optional(v.string()),
      }),
    ),
  ),
  // SCSS file(s) prepended to every `<style lang="scss">` block (`scssShared:`). Scalar arm kept for legacy rows.
  scssShared: v.optional(v.union(v.string(), v.array(v.string()))),
  // Directories on Sass's load path (`scssLoadPaths:`).
  scssLoadPaths: v.optional(v.array(v.string())),
  // Vite `define:` build-time globals, key -> JSON-encoded value (`defines:`).
  defines: v.optional(
    v.array(v.object({ key: v.string(), value: v.string() })),
  ),
  // Per-design-system importmap pins (`peers:`). Shared key: the build externalizes
  // `specifier` and the canvas importmap resolves `url` (survives `strip_ci_only_blocks`).
  peers: v.optional(
    v.array(v.object({ specifier: v.string(), url: v.string() })),
  ),
  frame: v.optional(v.string()),
  // Inline frame wrapper source (mutually exclusive with `frame`); bundled into
  // scratch and re-exported as `frameComponent`. Relative imports resolve from repo root.
  frameSource: v.optional(v.string()),
  // Language of `frameSource` (`tsx` / `jsx` / `vue`); defaults from `framework`.
  frameLanguage: v.optional(
    v.union(v.literal('tsx'), v.literal('jsx'), v.literal('vue')),
  ),
  // Vue app-install hook (`app.use(...)` plugins), re-exported as `installFrame`
  // and called before mount. `frameInstall` (path) and `frameInstallSource` (inline)
  // are mutually exclusive.
  frameInstall: v.optional(v.string()),
  frameInstallSource: v.optional(v.string()),
  // Module exporting an array of Vite plugins spread after the framework plugin
  // (`plugins` path XOR `pluginsSource` inline).
  plugins: v.optional(v.string()),
  pluginsSource: v.optional(v.string()),
  // Extra npm packages for the build scratch (`name -> semver`), also offered as
  // fallback resolution for repo-owned importers (e.g. transitive pnpm deps).
  extraPackages: v.optional(v.record(v.string(), v.string())),
  // Runtime CSS-in-JS engine needing a host-side style cache wrapper inside the
  // canvas iframe (maps 1:1 to `StyleCacheZ.kind` in `src/adapters/yamlSchema.ts`).
  // `none` = explicit no runtime injection; absent = undecided.
  styleCache: v.optional(
    v.union(
      v.literal('none'),
      v.literal('emotion'),
      v.literal('antd-cssinjs'),
      v.literal('griffel'),
      v.literal('styled-components'),
      v.literal('styletron'),
    ),
  ),
  // Extracted design tokens (`category -> { key: value }`), rendered into `tokens:`.
  tokens: v.optional(v.record(v.string(), v.record(v.string(), v.string()))),
  // Extracted typography presets (`label` + JSX `snippet`), rendered into `typography:`.
  typography: v.optional(
    v.array(v.object({ label: v.string(), snippet: v.string() })),
  ),
};
