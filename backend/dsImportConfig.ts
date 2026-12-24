import { v } from '../server/runtime/values';

// Single source of truth for the DS-import agent's `proposedConfig` field set.
//
// Used in both places that validate this shape so they can never drift apart:
//   - the DS-import run arm's `proposedConfig` column (runFields.ts)
//   - the `setProposedConfig` mutation's `patch` arg (designSystemImports.ts)
//
// Every field is optional: the schema column stores a partial best-guess, and
// the mutation does a partial-merge (`propose_config` sends only the fields it
// has new info for). Keep this aligned with the producer side: the worker type
// `ProposedConfigPatch` (services/journey-worker/src/backendClient.ts), the
// `propose_config` tool's Zod schema (services/journey-worker/src/dsImport/
// tools.ts), and the manifest renderer (dsImport/manifest.ts).
export const proposedConfigFields = {
  framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  name: v.optional(v.string()),
  // System-level design documentation (Markdown) the agent distils from the
  // repo's README / DESIGN.md / Storybook docs — principles and do's/don'ts.
  // Rendered into the manifest's top-level `docs:` block and handed to every
  // design agent. Kept as free-form prose (bounded by the agent's prompt).
  docs: v.optional(v.string()),
  slug: v.optional(v.string()),
  entry: v.optional(v.string()),
  // Inline entry module source. For a repo with no component barrel of its
  // own, this is what keeps the barrel in the manifest instead of generating
  // one into the user's working tree. Mutually exclusive with `entry`.
  entrySource: v.optional(v.string()),
  installCwd: v.optional(v.string()),
  // Package manager name (`npm`, `yarn`, `pnpm`, `bun`), optionally pinned with
  // `@<version>` (for example `pnpm@9.15.0`).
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
  // Scope → registry URL (issue #278). `default`/`*` sets the base.
  registry: v.optional(v.record(v.string(), v.string())),
  tailwindMode: v.optional(
    v.union(v.literal('v3'), v.literal('v4'), v.literal('none')),
  ),
  tailwindGlobalsCss: v.optional(v.array(v.string())),
  tailwindConfig: v.optional(v.string()),
  // Glob patterns appended to the user's tailwind `content:` array
  // via a generated wrapper config. Repo-relative or absolute
  // glob strings, not plain paths. Set by the agent when the user's
  // tailwind config has empty/preset-only `content:` (the
  // monorepo shared-preset case). Empty = the user's own
  // `content:` stands as-is; the daemon doesn't guess.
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
  // Vite resolve.alias entries the agent proposes — name → repo-rel
  // path. Emitted into the manifest's top-level `aliases:` block.
  // `path` XOR `source`: a path points at a file in the repo, `source` is
  // inline module text we synthesise into the scratch. `source` exists so a
  // shim never has to be generated into the user's working tree: a repo plus
  // its `statecraft.yaml` should be a complete description of the build.
  aliases: v.optional(
    v.array(
      v.object({
        name: v.string(),
        path: v.optional(v.string()),
        source: v.optional(v.string()),
      }),
    ),
  ),
  // SCSS file(s) prepended to every `<style lang="scss">` block, in
  // order (manifest `scssShared:`). A list since issue #249, because
  // one `@import` can only satisfy one shared module and real setups
  // inject several (functions + mixins + breakpoints). The scalar
  // arm stays for rows written before the widening.
  scssShared: v.optional(v.union(v.string(), v.array(v.string()))),
  // Directories on Sass's load path, so a shared file's own bare
  // `@use 'abstracts/mixins'` resolves (manifest `scssLoadPaths:`).
  scssLoadPaths: v.optional(v.array(v.string())),
  // Vite `define:` build-time globals — key → JSON-encoded value
  // (manifest `defines:`). For repos that read build-time globals at
  // module init (e.g. Affine's `BUILD_CONFIG`).
  defines: v.optional(
    v.array(v.object({ key: v.string(), value: v.string() })),
  ),
  // Per-design-system importmap pins (manifest `peers:`). The agent sets
  // these when the repo needs a different major of a package the canvas
  // already pins — styled-components v6 against the host's v5 being the
  // case that motivated it (issue #276). Unlike the build blocks above this
  // is a SHARED key: the build reads the specifier (to externalise it) and
  // the row carries the url (which the frame importmap resolves against),
  // so it survives `strip_ci_only_blocks` and must be emitted by both
  // manifest emitters, not just the durable one.
  peers: v.optional(
    v.array(v.object({ specifier: v.string(), url: v.string() })),
  ),
  frame: v.optional(v.string()),
  // Inline frame wrapper source — an alternative to `frame` (a
  // path) for when the repo has no single module to point at
  // because the styling context is scattered (a theme provider
  // mounted in main.tsx, a global CSS file the entry barrel never
  // imports, an Emotion `<GlobalStyles/>` injector). The agent
  // authors a small wrapper here; the bundler writes it into
  // scratch and re-exports its default as `frameComponent`, exactly
  // like `frame`. Mutually exclusive with `frame`. Relative imports
  // are resolved against the repo root.
  frameSource: v.optional(v.string()),
  // Language of `frameSource`, picking the synthesised file's
  // extension: `tsx` / `jsx` (React) or `vue` (a Vue SFC). Absent
  // defaults from `framework`.
  frameLanguage: v.optional(
    v.union(v.literal('tsx'), v.literal('jsx'), v.literal('vue')),
  ),
  // Vue app-install hook — the app-level half of the frame contract.
  // `frameSource` is a component and cannot call `app.use()`, so a
  // library that installs as a plugin (Vuetify's `createVuetify()`,
  // PrimeVue, vue-i18n) arrives through here instead. The bundler
  // re-exports the default as `installFrame` and both the canvas and
  // the render harness call it on the frame's app before mount.
  // `frameInstall` (a path) and `frameInstallSource` (inline) are
  // mutually exclusive, same rule as `frame` / `frameSource`.
  frameInstall: v.optional(v.string()),
  frameInstallSource: v.optional(v.string()),
  // `plugins` (a path) and `pluginsSource` (inline) are the two routes to
  // one thing again: a module exporting an array of Vite plugins, spread
  // into the generated config after the framework plugin. For a transform
  // the repo's own build applies and ours does not.
  plugins: v.optional(v.string()),
  pluginsSource: v.optional(v.string()),
  // Extra npm packages for the build scratch, name -> semver range. The
  // scratch resolves `pluginsSource` / `frameInstallSource` imports from its
  // own node_modules, and pnpm only exposes direct dependencies, so a Nuxt
  // app's transitively-installed `unplugin-vue-components` is unreachable
  // and a version pin matching the repo's own config has nowhere else to go.
  // A listed package is also offered to repo-owned importers as a fallback
  // (issue #263), which is the only way a generated file like Nuxt's
  // `.nuxt/app.config.mjs` can reach a transitive dep.
  extraPackages: v.optional(v.record(v.string(), v.string())),
  // Runtime CSS-in-JS engine the DS injects styles via. Distinct
  // from `cssEngine` above (which covers build-time engines like
  // vanilla-extract / panda that compile to static CSS). This
  // covers libraries that inject `<style>` tags at component
  // render time. They need a host-side cache wrapper to keep
  // their styles inside the canvas iframe instead of leaking into
  // the editor document. The five values map 1:1 to
  // `StyleCacheZ.kind` literals in src/adapters/yamlSchema.ts.
  // `none` = explicit "no runtime injection" (Tailwind / vanilla
  // CSS); absent = agent hasn't decided yet.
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
  // Design tokens the agent extracts from the repo's theme/tokens
  // module (e.g. `src/styles/theme.ts`). Shape: category → (key →
  // value), e.g. { colors: { bg: "#0b0c10" }, spacing: { sm: "8px" } }.
  // Rendered into the editor surface's `tokens:` block; categories map
  // to CSS variables (--color-*, --space-*, …) in the canvas. Kept as a
  // free-form record so the agent can supply any subset of the token
  // categories `TokensZ` accepts without re-enumerating them here.
  tokens: v.optional(v.record(v.string(), v.record(v.string(), v.string()))),
  // Text-style presets the agent extracts from the repo's typography
  // components / type-ramp helpers. Each entry: a `label` (e.g. "Heading 1",
  // "Body") and a JSX `snippet` the canvas Text tool drops (e.g.
  // `<Heading size="7">Text</Heading>` or `<p className="display-lg">Text</p>`).
  // Rendered into the editor surface's `typography:` block.
  typography: v.optional(
    v.array(v.object({ label: v.string(), snippet: v.string() })),
  ),
};
