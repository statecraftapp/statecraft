//! Repo-authored `statecraft.yaml` manifest parser for `statecraft publish`.
//!
//! The manifest is the canonical config of a `kind: live` design system
//! when the engineer ships from CI. It lives in the repo, next to the
//! bundle entry, and is uploaded to Backend by `statecraft publish` along
//! with the freshly-built bundle. Web editor flips read-only for these
//! rows and rejects YAML writes server-side; source of truth is the file.
//!
//! Mental model: this is `package.json` for design systems. The full
//! schema is enforced by the TS validator (`src/adapters/yamlSchema.ts`)
//! when the YAML lands in Backend; here we only parse the two pieces the
//! Rust CLI itself needs to do its job:
//!
//!   - `build:` block — entry path + framework + optional frame wrapper.
//!     Required for CI publish; the CLI hands these to `build_live_bundle`.
//!   - `scope:` field — optional list of identifiers. Used to diff against
//!     the bundle's named exports for the publish-time mismatch warning
//!     (and the `--strict-scope` flag).
//!
//! Everything else passes through verbatim as the original YAML string;
//! the server validates the whole body when it lands.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::importer::bundler::Framework;

/// Parsed manifest: the original YAML text plus the build block and
/// scope list extracted from it. Other top-level fields are not parsed
/// here — the server's TS validator owns full-schema validation.
#[derive(Debug)]
pub struct Manifest {
    /// Non-fatal problems found while loading. Today: keys the build does not
    /// read, which serde would otherwise drop in silence (issue #256). Carried
    /// on the manifest rather than returned separately so every caller that
    /// already loads one — `run_ci_publish`, `run_live_build`, `live status` —
    /// gets them without a signature change, and none of them can forget to
    /// ask.
    pub warnings: Vec<crate::importer::BuildWarning>,
    /// Absolute path the manifest was loaded from. Used to resolve
    /// `build.entry` / `build.frame` against the manifest's own
    /// directory.
    pub path: PathBuf,
    /// Original YAML body, byte-identical to what was on disk. This is
    /// what the publish mutation uploads.
    pub yaml: String,
    /// Top-level `name:` — the design system's display name. `None` when
    /// the manifest omits it (the caller then falls back to a slug-derived
    /// name for the Backend row's `name` column).
    pub name: Option<String>,
    /// Top-level `slug:` — which design-system row this manifest publishes
    /// to. `None` when the manifest omits it, in which case `publish`
    /// requires `--slug`. Read here so the manifest can be the source of
    /// truth for the slug too (issue #49): a repo that declares it gets the
    /// same target from CI and from a laptop, instead of the slug living
    /// only in a workflow file the desktop daemon never reads.
    pub slug: Option<String>,
    /// Top-level `repo:`, the repository this manifest is in. `statecraft
    /// publish` saves it with the design system, so the team server can fetch
    /// the repository and run its dev server.
    pub repo: Option<ManifestRepo>,
    pub build: ManifestBuild,
    /// Top-level `vueVersion:` — optional exact Vue version (e.g. `3.5.13`)
    /// pinning BOTH the scratch `@vue/compiler-sfc` and the in-iframe runtime
    /// in lockstep. `None` (the common case) falls back to the host default
    /// (`DEFAULT_VUE_VERSION` in `bundler.rs` / `hostPeers.ts`). Ignored for
    /// React. Unlike most build config this is a shared key: it is not
    /// stripped by `strip_ci_only_blocks`, so it also reaches the editor row
    /// and the canvas importmap (see issue #177).
    pub vue_version: Option<String>,
    /// Top-level `peers:` — per-design-system importmap pins (Mechanism 2).
    /// Empty when absent. Shared key; see `ManifestPeer`.
    pub peers: Vec<ManifestPeer>,
    /// Hand-authored identifiers exposed to state JSX. Empty if absent
    /// from the manifest. Diffed against the bundle's named exports for
    /// the publish-time mismatch warning.
    pub scope: Vec<String>,
    /// Top-level `scopeNamespace:` when set — a whole-module alias. Read only
    /// so the `scope_empty` warning can stay silent for a manifest that binds
    /// its bundle this way instead of by name.
    pub scope_namespace: Option<String>,
    /// Families named by the top-level `fonts:` block. The build does not act
    /// on `fonts:`; it stays a server-owned key that `strip_ci_only_blocks`
    /// leaves on the row for the editor to inject into the frame head. But the
    /// missing-face warning has to know what the frame will supply, or it
    /// reports a font the author has already declared. Empty when absent.
    pub font_families: Vec<String>,
    /// Whether the top-level `stylesheets:` block names anything. Read for the
    /// same reason and no other: the build cannot see inside an external
    /// stylesheet, so a manifest that has one gets a hedged warning rather than
    /// a confident one.
    pub has_stylesheets: bool,
    /// Whether `styleCache.kind` names a runtime CSS-in-JS library, such as
    /// `emotion` or `styled-components`. Such a bundle has no CSS file, so the
    /// empty-CSS warning does not apply.
    pub runtime_style_cache: bool,
    /// Bundle exports that `providers` uses: each provider's and sibling's
    /// `import`, and the first name of every `$ref` and `$factory`. These need
    /// not be in `scope`, so the scope warning leaves them out.
    pub provider_names: Vec<String>,
    /// Extra UnoCSS safelist entries: the author's `unocss.build.safelist:`
    /// plus icon utility classes harvested from `components[].snippet`. Merged
    /// here rather than in the bundler so there is one answer to "what does
    /// this manifest add to the safelist", and so the snippet harvest happens
    /// where the snippets are already parsed.
    pub unocss_extra_safelist: Vec<String>,
    /// Top-level `cssEngine:` field — `vanilla-extract` / `linaria` /
    /// `pigment-css` / `stylex` / `compiled` / `macaron` / `panda`, or
    /// absent for "no engine". Validated against the registry on
    /// load; typos hard-error at parse time so a misspelled engine
    /// doesn't silently publish a broken bundle.
    pub css_engine: Option<String>,
    /// Top-level `pandaConfig:` field — repo-relative path to
    /// `panda.config.*`. Required when `css_engine == Some("panda")`;
    /// the bundler hard-errors at preflight otherwise.
    pub panda_config: Option<String>,
    /// Top-level `cssEngineImports:` field — extra side-effect imports
    /// the bundler prepends to the scratch entry alongside the engine's
    /// registry-default `entry_imports`. Required for
    /// `css_engine == Some("panda")` (Panda's layer-directive CSS
    /// lives wherever the user puts it). Optional for every other
    /// engine. Empty when absent from the manifest.
    pub css_engine_imports: Vec<String>,
    /// Top-level `cssEngineImportsReplaceDefaults:` field — when
    /// `true`, the engine's registry-default `entry_imports` are
    /// skipped and only `css_engine_imports` is prepended. Escape
    /// hatch for non-standard setups; defaults to `false`.
    pub css_engine_imports_replace_defaults: bool,
    /// Resolved contents of the manifest's `tailwind.build:` sub-block.
    /// `None` when the block is absent; otherwise carries the resolved
    /// mode + paths the CI publish path threads into `LiveBundleSpec`.
    /// Mirrors the sidecar shape for the desktop daemon's `kind: live`
    /// path. Without this, agent-imported DSes that legitimately need
    /// Tailwind build bundles with theme tokens but no utility classes:
    /// a silent canvas-render failure.
    ///
    /// The sibling `tailwind.render:` sub-block is the editor's runtime
    /// Tailwind Play CDN config; it's intentionally not parsed here
    /// (`load_manifest` ignores it and `strip_ci_only_blocks` leaves it
    /// in the row YAML for the editor to consume).
    pub tailwind_build: Option<ManifestTailwindBuild>,
    /// Resolved contents of the manifest's `unocss.build:` sub-block.
    /// `None` when the block is absent (the typical case for non-UnoCSS
    /// repos). When `Some`, the CI publish path threads it into
    /// `LiveBundleSpec.unocss_build` and the bundler wires UnoCSS's
    /// `unocss/vite` plugin + presets + virtual-CSS-module import.
    /// Mirrors the shape of `tailwind_build` deliberately: UnoCSS is
    /// config-heavy enough (presets, transformers, attributify mode)
    /// to warrant a dedicated block rather than riding flat
    /// `cssEngine: unocss`.
    pub unocss_build: Option<ManifestUnocssBuild>,
    pub install: ManifestInstall,
    /// Top-level `aliases:` list — Vite `resolve.alias` entries. Empty
    /// when absent.
    pub aliases: Vec<ManifestAlias>,
    /// Top-level `resolveConditions:` list — extra Vite
    /// `resolve.conditions` to honour. Empty when absent.
    pub resolve_conditions: Vec<String>,
    /// Top-level `scssShared:` — repo-relative path(s) to SCSS files
    /// prepended to every `<style lang="scss">` block, in order. Empty
    /// when absent.
    ///
    /// A list rather than a single path since issue #249: real setups
    /// inject several modules (twenty-ui's vite config `@use`s three:
    /// functions, mixins, breakpoints, and a single `@import` can only
    /// ever satisfy one of them). Accepts a scalar or a sequence in
    /// YAML, so every existing `scssShared: ./x.scss` manifest keeps
    /// working untouched.
    pub scss_shared: Vec<String>,
    /// Top-level `scssLoadPaths:` — repo-relative directories added to
    /// Sass's load path, so a shared file's own bare `@use 'abstracts/x'`
    /// resolves. Empty when absent. Mirrors what an app's vite config
    /// does with `css.preprocessorOptions.scss.loadPaths`; without it,
    /// `scssShared` files that aren't self-contained fail to compile.
    pub scss_load_paths: Vec<String>,
    /// Top-level `defines:` list — Vite `define:` build-time globals.
    /// Empty when absent.
    pub defines: Vec<ManifestDefine>,
}





/// UnoCSS build-time configuration parsed from the manifest's
/// `unocss.build:` sub-block. Paths stay as repo-relative strings here;
/// the bundler resolves them against `repo_root` at scratch-config
/// emit time (UnoCSS's Vite plugin needs an absolute path, but we
/// don't canonicalise here because the path doesn't have to exist on
/// disk yet: `uno.config.ts` can be in a TypeScript-only repo that
/// builds via `ts-node` at runtime).
#[derive(Debug, Clone)]
pub struct ManifestUnocssBuild {
    /// Repo-relative path to `uno.config.{ts,js,mjs,cjs}`. `None` when
    /// the sub-block omits `config:`; UnoCSS's own resolver then
    /// walks for a conventionally-named config file at the user's
    /// repo root.
    pub config: Option<String>,
    /// Repo-relative paths to CSS files the bundler also imports
    /// alongside `virtual:uno.css`. Empty when the sub-block omits
    /// `globalsCss:`.
    pub globals_css: Vec<String>,
    /// UnoCSS preset names (`uno`, `attributify`, `icons`, etc.).
    /// Each maps to an `@unocss/preset-<name>` scratch devDep + a
    /// `preset<Pascal>()` entry in the plugin call. Empty when the
    /// sub-block omits `presets:` — the user's `uno.config.*` then
    /// owns preset selection entirely.
    pub presets: Vec<String>,
    /// Extra class names to emit CSS for regardless of what the repo scan
    /// finds. UnoCSS is JIT and scans the design system's own repo; a state's
    /// source lives in Backend, so anything a designer types there is invisible
    /// to it. The shared utility surface covers the ordinary vocabulary
    /// automatically — this block is for the classes only the author knows,
    /// above all `presetIcons` names like `i-mdi:server`, whose set is
    /// unbounded and depends on which `@iconify-json/<collection>` is
    /// installed. Empty when the sub-block omits `safelist:`.
    pub safelist: Vec<String>,
}

/// Tailwind build-time configuration parsed from the manifest's
/// `tailwind.build:` sub-block. Paths are absolute (canonicalised
/// against the manifest's directory at load time) so the bundler
/// doesn't have to re-resolve them.
#[derive(Debug, Clone)]
pub struct ManifestTailwindBuild {
    /// `"v3"` / `"v4"` / `"none"`. Parsed via
    /// `TailwindMode::from_sidecar`; unknown strings fall to None.
    pub mode: String,
    /// Repo-relative globals CSS paths the bundler `@import`s. Empty
    /// when the block omits `globalsCss:`. Resolved absolute against
    /// the manifest's directory.
    pub globals_css: Vec<PathBuf>,
    /// Absolute path to `tailwind.config.{ts,js,mjs,cjs}` — required
    /// for v3 mode (the build hard-errors at preflight otherwise),
    /// optional / ignored for v4 / none.
    pub config: Option<PathBuf>,
    /// Absolute-path glob patterns appended to the user's tailwind
    /// `content:` array via a generated wrapper config. Empty when
    /// absent, leaving the user's own `content:` to stand alone.
    ///
    /// Motivated by monorepo shared-preset configs (dub's
    /// `@dub/tailwind-config`) whose `content:` paths resolve against
    /// the preset's own directory and thus scan the wrong tree. Rather
    /// than the bundler guessing the right paths from the entry's
    /// location (which would breach "ask, don't detect"), the
    /// DS-import agent inspects the user's tailwind config and proposes
    /// explicit globs as `proposedConfig.tailwindContent`. The worker
    /// renders the array here; the bundler honours it verbatim.
    ///
    /// Stored as raw glob strings rather than PathBufs, because globs
    /// aren't canonicalisable (they include `**` segments). Resolved against
    /// manifest_dir at load time so the bundler doesn't re-resolve.
    pub content: Vec<String>,
}

#[derive(Debug)]
pub struct ManifestBuild {
    /// Absolute path to the bundle entry, resolved against the
    /// manifest's directory.
    pub entry_abs: PathBuf,
    /// Inline entry module source (`build.entrySource`). When set, the
    /// bundler synthesises the barrel into the scratch and `entry_abs` is a
    /// placeholder it never reads.
    pub entry_source: Option<String>,
    pub framework: Framework,
    /// Absolute path to the optional provider wrapper. `None` when the
    /// manifest doesn't declare `build.frame`.
    pub frame_abs: Option<PathBuf>,
    /// Inline frame wrapper source from `build.frameSource`. `None` when
    /// absent. Mutually exclusive with `frame_abs`: `load_manifest`
    /// rejects a manifest that declares both.
    pub frame_source: Option<String>,
    /// Language for `frame_source` (`tsx` / `jsx` / `vue`), used by the
    /// bundler to pick the scratch frame file's extension. `None` when
    /// `frame_source` is `None` or the manifest omits `frameLanguage`
    /// (the bundler then defaults from `framework`).
    pub frame_language: Option<String>,
    /// Absolute path to the optional app-install hook (`build.frameInstall`).
    /// `None` when the manifest doesn't declare one.
    pub frame_install_abs: Option<PathBuf>,
    /// Inline app-install hook source from `build.frameInstallSource`.
    /// Mutually exclusive with `frame_install_abs`.
    pub frame_install_source: Option<String>,
    /// Absolute path to a module whose default export is an array of Vite
    /// plugins (`build.plugins`). `None` when the manifest declares none.
    ///
    /// This is the escape hatch for a transform the repo's own build applies
    /// and ours does not. We emit our own Vite config and never read theirs,
    /// so anything their plugins injected (`unplugin-auto-import`'s
    /// `defineStore` / `ElMessage`, a component auto-registration, a
    /// framework-specific SFC pass) is absent from our build, and the
    /// bundle then throws `X is not defined` at evaluation. Rather than
    /// maintaining a table of library names we know how to wire (which goes
    /// stale the moment a library ships something new), the author writes the
    /// plugin call as code and we execute it. Same trust model as
    /// `workspaceBuildCommand`, which is already arbitrary code.
    pub plugins_abs: Option<PathBuf>,
    /// Inline plugin-array source from `build.pluginsSource`. Mutually
    /// exclusive with `plugins_abs`.
    pub plugins_source: Option<String>,
    /// `build.extraPackages` — npm packages (name → semver range) installed
    /// into the build scratch alongside the ones the bundler picks itself.
    /// Empty when absent. See `LiveBundleSpec::extra_packages` for why a
    /// manifest needs this at all.
    pub extra_packages: std::collections::BTreeMap<String, String>,
    /// Build with the repo's own bundler (`build.bundler`). `None` keeps the
    /// built-in bundler.
    pub native: Option<crate::importer::native_build::NativeBuildOptions>,
}

/// Install-time configuration parsed from the manifest's top-level `install:`
/// block. This is the shape the sidecar used to carry and the `statecraft
/// publish` CLI flags used to supply, now unified into the manifest so the
/// desktop daemon and CI publish read identical install config (issue #49). All
/// fields default to absent, meaning install at the manifest dir with the
/// package manager named in package.json's `packageManager` field.
///
/// The rule that `installCommand` suppresses `packageManager` and `skipInstall`
/// is applied at parse time, so the daemon and publish see the same effective
/// triple.
#[derive(Debug, Clone, Default)]
pub struct ManifestInstall {
    /// Path relative to the manifest's directory (may contain `../`)
    /// where dependency install runs. `None` → the manifest dir.
    pub install_cwd: Option<String>,
    /// Verbatim install command — when set, suppresses the other fields.
    pub install_command: Option<String>,
    /// `npm` / `pnpm` / `yarn` / `bun`. `None` → the `packageManager` field in
    /// package.json. Lockfiles are never read.
    pub package_manager: Option<String>,
    /// The version after `@` in `install.packageManager`, such as `12.3.4`
    /// in `pnpm@12.3.4`. pnpm and Yarn run through Corepack at this version.
    pub package_manager_version: Option<String>,
    /// Top-level `env:`. Set on every process the build starts: install,
    /// workspace build, bundler and dev server.
    pub env: std::collections::BTreeMap<String, String>,
    /// Top-level `node:`. The Node version to build with, and optionally the
    /// version manager that runs it when the running Node is a different
    /// version. Statecraft only uses a version that is already installed.
    /// With no manager, the running Node must be this version.
    pub node: Option<crate::node_manager::NodeBlock>,
    pub skip_install: bool,
    pub run_install_scripts: bool,
    /// Shell command run after install, before `vite build` (monorepos).
    pub workspace_build_command: Option<String>,
    /// Scope → registry URL, applied as install flags (issue #278).
    ///
    /// A company design system routinely routes its own scope at a private
    /// registry through a committed `.npmrc`, and its packages are just as
    /// routinely mirrored on public npm at matching versions — so a scope
    /// redirect is the whole of what an import needs. Until this key existed
    /// the only way to pass one was `installCommand`, which takes over the
    /// entire install line and therefore suppresses `packageManager` and
    /// `skipInstall`: a repo needing one registry override lost the whole
    /// install-configuration surface to get it.
    ///
    /// The env-var form does not work — `npm_config_@scope:registry` is
    /// ignored by pnpm when a project `.npmrc` disagrees (verified). The CLI
    /// flag does, which is why this is emitted as flags rather than
    /// environment.
    ///
    /// **A scope is deliverable for npm and pnpm only.** Yarn and bun have no
    /// command-line form for a scoped registry — bun ignores
    /// `--@scope:registry=` silently, and Berry refuses the env-var spelling
    /// of `npmScopes` outright — so their setting lives in a repo file
    /// (`.yarnrc.yml`, `bunfig.toml`) that Statecraft does not write. The base
    /// entry (`default` / `*`) still works for both. A scoped entry on either
    /// is reported as a `registry_scope_unsupported` build warning rather than
    /// dropped in silence; see `bundler::registry_support_warnings`.
    ///
    /// A `BTreeMap` rather than a `HashMap` so the emitted flag order is
    /// stable: an install command that differs run to run is a build that
    /// cannot be compared to its predecessor.
    pub registry: std::collections::BTreeMap<String, String>,
}

/// One Vite `resolve.alias` entry parsed from the manifest's top-level
/// `aliases:` list. `name` is the bare-import key; the target is either a
/// path relative to the manifest's directory or inline module source we
/// synthesise into the scratch. Mirrors
/// [`crate::importer::bundler::BundleAlias`].
#[derive(Debug, Clone)]
pub struct ManifestAlias {
    pub name: String,
    pub target: crate::importer::bundler::AliasTarget,
}

/// One entry from the manifest's top-level `peers:` list — a design system's
/// own pin for a bare specifier.
///
/// A SHARED key, like `vueVersion`: not stripped by `strip_ci_only_blocks`,
/// because both halves are load-bearing and they live on opposite sides of the
/// split. The build externalises the specifier so the bundle emits a bare
/// import instead of inlining a private copy, and the row carries the URL that
/// the frame importmap resolves that bare import against. Either half alone is
/// a blank frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestPeer {
    pub specifier: String,
    pub url: String,
}

/// One Vite `define:` entry parsed from the manifest's top-level
/// `defines:` list. `value` is the JSON-encoded form embedded verbatim
/// into the scratch `vite.config.mjs` (same contract as the sidecar's
/// old `SidecarDefine`).
#[derive(Debug, Clone)]
pub struct ManifestDefine {
    pub key: String,
    pub value: String,
}

/// The manifest's `repo:` block. Given by the author, never inferred.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ManifestRepo {
    /// Full address of the repository: https, http or SSH. See
    /// [`crate::git_address::parse_repo_address`].
    pub url: String,
    /// Branch to fetch. `None` uses the repository's default branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Folder in the repository that holds this manifest. `None` is the
    /// repository's root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum ManifestError {
    #[error("manifest at {path}: `repo.url` is `{got}`. {why}")]
    BadRepoUrl { path: PathBuf, got: String, why: String },
    #[error("manifest at {path}: `env` names must use letters, digits and `_`, and must not start with a digit. Got `{got}`.")]
    BadEnvName { path: PathBuf, got: String },
    #[error("manifest at {path}: `node.manager` must be nvm, fnm or volta. Got `{got}`.")]
    BadNodeManager { path: PathBuf, got: String },
    #[error("manifest at {path}: `node.version` must be a version such as `22.12.0`. With `node.manager` set it must have all 3 parts. Got `{got}`.")]
    BadNodeVersion { path: PathBuf, got: String },
    #[error("manifest at {path}: `node.version` must be in quotes, such as `version: \"22.12.0\"`. YAML reads an unquoted version as a number and can drop digits, so `22.10` becomes 22.1. This one was read as {got}.")]
    NodeVersionNotQuoted { path: PathBuf, got: String },
    #[error("manifest at {path}: `node:` needs `version`, for example `node: {{ version: \"22.12.0\" }}` or `node: {{ manager: fnm, version: \"22.12.0\" }}`.")]
    IncompleteNode { path: PathBuf },
    #[error("manifest at {path}: `build.classScanner` must be `tailwind4`, `tailwind3`, `unocss`, `panda` or `none`. Got `{got}`.")]
    BadClassScanner { path: PathBuf, got: String },
    #[error("manifest at {path}: `build.devServerMemoryMb` must be a whole number of megabytes, 256 or more. Got `{got}`.")]
    BadDevServerMemory { path: PathBuf, got: u64 },
    #[error("manifest not found at {0}")]
    NotFound(PathBuf),
    #[error("manifest at {path} can't be read: {source}")]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("manifest at {path} isn't valid YAML: {source}")]
    Yaml {
        path: PathBuf,
        #[source]
        source: serde_yaml::Error,
    },
    #[error("manifest at {path}: build.extraPackages entry `{name}` — {reason}. Each key is an npm package name and each value a semver range, e.g. `unplugin-vue-components: \"^32.0.0\"`.")]
    BadExtraPackage { path: PathBuf, name: String, reason: String },
    #[error("manifest at {path}: `source:` block is `{got}`. Write `source:\n  live: true` — the wire form is the flag `live: true`, not `kind: live`. (`kind:` is the shape the editor NORMALISES to internally, which is why every doc calls these \"kind: live\" design systems; the manifest doesn't use it.) The other accepted forms are `none: true`, `css: true`, `npm: <pkg>` + `version:`, and `host: <name>`, none of which a repo publishes with.")]
    BadSource { path: PathBuf, got: String },
    #[error("manifest at {path} is missing required `build:` block — add `build: {{ entry: ./src/index.tsx, framework: react }}`")]
    MissingBuild { path: PathBuf },
    #[error("manifest at {path}: build.framework must be `react` or `vue`, got `{got}`")]
    UnknownFramework { path: PathBuf, got: String },
    #[error("manifest at {path}: build.bundler must be `legacy`, `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro`, got `{got}`")]
    UnknownBundler { path: PathBuf, got: String },
    #[error("manifest at {path}: `build.bundler: {bundler}` needs `build.bundlerConfig`, the config file the repo's production build uses, for example `{bundler}.config.js`.")]
    BundlerConfigRequired { path: PathBuf, bundler: String },
    #[error("manifest at {path}: build.{field} path `{value}` doesn't exist (looked at {resolved})")]
    BundlerPathMissing {
        path: PathBuf,
        field: &'static str,
        value: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: build.entry path `{entry}` doesn't resolve to an existing file (looked at {resolved})")]
    EntryMissing {
        path: PathBuf,
        entry: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: build.frame path `{frame}` doesn't resolve to an existing file (looked at {resolved})")]
    FrameMissing {
        path: PathBuf,
        frame: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: `{found}` is not read by the build — `{}` is {}, not {}. Move it there. A key in the wrong block is dropped without being read: the build succeeds and the bundle silently lacks whatever `{expected}` configures.", key_leaf(.found), key_place(.expected), key_place(.found))]
    MisplacedKey {
        path: PathBuf,
        /// The path as written, e.g. `build.defines`.
        found: String,
        /// The path it should have been written at, e.g. `defines`.
        expected: &'static str,
    },
    #[error("manifest at {path}: `autoImport:` was removed — move the repo's own `AutoImport({{…}})` / `Components({{…}})` calls into `build.pluginsSource` verbatim (a module whose default export is an array of Vite plugins). Leaving the block in place would build green and drop every identifier those plugins inject.")]
    RemovedAutoImport { path: PathBuf },
    #[error("manifest at {path}: build.plugins and build.pluginsSource are mutually exclusive — declare a path with `plugins:` OR inline source with `pluginsSource:`, not both")]
    PluginsConflict { path: PathBuf },
    #[error("manifest at {path}: build.plugins `{plugins}` doesn't exist (resolved to {resolved})")]
    PluginsMissing {
        path: PathBuf,
        plugins: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: build.entry and build.entrySource are mutually exclusive — declare a path with `entry:` OR inline source with `entrySource:`, not both")]
    EntryConflict { path: PathBuf },
    #[error("manifest at {path}: build has neither `entry:` nor `entrySource:` — the bundle needs something to re-export")]
    EntryTargetMissing { path: PathBuf },
    #[error("manifest at {path}: build.frame and build.frameSource are mutually exclusive — declare a path with `frame:` OR inline source with `frameSource:`, not both")]
    FrameConflict { path: PathBuf },
    #[error("manifest at {path}: build.frameInstall path `{frame_install}` doesn't resolve to an existing file (looked at {resolved})")]
    FrameInstallMissing {
        path: PathBuf,
        frame_install: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: build.frameInstall and build.frameInstallSource are mutually exclusive — declare a path with `frameInstall:` OR inline source with `frameInstallSource:`, not both")]
    FrameInstallConflict { path: PathBuf },
    #[error("manifest at {path}: build.{key} has no default export. We write it into the build scratch as `{file}`, and the generated bundle barrel reads it as `{reader}` — so this module must DEFAULT-export {shape}. A named `{binding}` export is not read, and the build fails several minutes later with `1 name imported but not exported: default`.")]
    MissingDefaultExport {
        path: PathBuf,
        /// The manifest key as written, e.g. `frameInstallSource`.
        key: &'static str,
        /// The scratch file we synthesise it into.
        file: &'static str,
        /// The barrel line that consumes it, quoted verbatim.
        reader: &'static str,
        /// What the default has to be, in words.
        shape: &'static str,
        /// The name the author most plausibly exported instead.
        binding: &'static str,
    },
    #[error("manifest at {path}: cssEngine `{got}` is not supported — pick one of {supported}")]
    UnknownCssEngine {
        path: PathBuf,
        got: String,
        supported: String,
    },
    #[error("manifest at {path}: tailwind.build.globalsCss path `{globals_css}` doesn't resolve to an existing file (looked at {resolved})")]
    TailwindGlobalsMissing {
        path: PathBuf,
        globals_css: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: tailwind.build.config path `{config}` doesn't resolve to an existing file (looked at {resolved})")]
    TailwindConfigMissing {
        path: PathBuf,
        config: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: install.installCwd `{install_cwd}` doesn't resolve to an existing directory (looked at {resolved})")]
    InstallCwdMissing {
        path: PathBuf,
        install_cwd: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: `install.packageManager` must be npm, pnpm, yarn or bun, with an optional version such as `pnpm@12.3.4`. Got `{got}`.")]
    BadPackageManager { path: PathBuf, got: String },
    #[error("manifest at {path}: scssShared path `{scss_shared}` doesn't resolve to an existing file (looked at {resolved})")]
    ScssSharedMissing {
        path: PathBuf,
        scss_shared: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: scssLoadPaths entry `{load_path}` doesn't resolve to an existing directory (looked at {resolved})")]
    ScssLoadPathMissing {
        path: PathBuf,
        load_path: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: vueVersion `{got}` isn't a valid version — use an exact published version like `3.5.13` (digits, dots, and -/+ pre-release tags only)")]
    BadVueVersion { path: PathBuf, got: String },
    #[error("manifest at {path}: `peers` entry `{specifier}` cannot override a locked host pin — react, react-dom, scheduler, the routing primitives, vue and the Vue runtime aliases must resolve to the same module as the host, or the frame gets two copies and stops rendering. Remove the entry; the host pin is the one that works.")]
    LockedPeerSpecifier { path: PathBuf, specifier: String },
    #[error("manifest at {path}: `peers` entry `{specifier}` has url `{url}` — a peer url must be on `https://esm.sh/`, which is the only host the canvas CSP allows scripts from. Anything else is fetched and refused at render time, with nothing on this side reporting it.")]
    BadPeerUrl {
        path: PathBuf,
        specifier: String,
        url: String,
    },
    #[error("manifest at {path}: `peers` entry has an empty {field}")]
    EmptyPeerField { path: PathBuf, field: &'static str },
    #[error("manifest at {path}: vueVersion `{got}` pins Vue {major}, but Statecraft supports Vue 3 only — the canvas runtime calls `createApp` and the bundler uses `@vitejs/plugin-vue`, neither of which exists for Vue 2. See VUE_SUPPORT.md.")]
    UnsupportedVueMajor {
        path: PathBuf,
        got: String,
        major: u32,
    },
    #[error("manifest at {path}: aliases entry `{name}` sets both `path:` and `source:` — declare a path OR inline source, not both")]
    AliasTargetConflict { path: PathBuf, name: String },
    #[error("manifest at {path}: aliases entry `{name}` has neither `path:` nor `source:` — an alias needs somewhere to point")]
    AliasTargetMissing { path: PathBuf, name: String },
    #[error("manifest at {path}: aliases entry `{name}` path `{alias_path}` doesn't resolve to an existing file or directory (looked at {resolved})")]
    AliasPathMissing {
        path: PathBuf,
        name: String,
        alias_path: String,
        resolved: PathBuf,
    },
    #[error("manifest at {path}: aliases entry name `{name}` is invalid — {reason}")]
    BadAliasName {
        path: PathBuf,
        name: String,
        reason: String,
    },
    #[error("manifest at {path}: defines entry key `{key}` is invalid — {reason}")]
    BadDefineKey {
        path: PathBuf,
        key: String,
        reason: String,
    },
    #[error("manifest at {path}: defines entry `{key}` has value `{value}`, which esbuild rejects. A define value is embedded VERBATIM into the build config and must be a JSON literal or an entity name — so a STRING needs its own quotes inside it (value: '\"{value}\"', not value: '{value}'). Numbers, booleans, null, objects and dotted names like `globalThis.foo` are fine as they are.")]
    BadDefineValue {
        path: PathBuf,
        key: String,
        value: String,
    },
}

/// Keys the manifest legitimately carries that this binary does not read. They
/// belong to the server's Zod schema (`src/adapters/yamlSchema.ts`) and drive
/// the editor's component palette, token panel and text-style switcher, none of
/// which the bundler touches. Listing them here lets an unrecognised key be
/// reported as a mistake rather than as noise.
///
/// Paths are as `serde_ignored` reports them: dotted, with `[n]` for sequence
/// indices, which is why the check below compares the first segment. A key
/// nested inside one of these (`components[0].snippet`) is the server's
/// business too, so matching the root is enough.
///
/// Kept in sync by hand. A key added here that the schema does not have costs
/// one un-warned typo; a schema key missing here costs one spurious warning on
/// an otherwise-correct manifest. Neither breaks a build.
const SERVER_OWNED_KEYS: &[&str] = &[
    "additionalModules",
    "assets",
    "components",
    "docs",
    "fallbackProps",
    "fonts",
    "globalCss",
    "handoff",
    "previewBackground",
    "providers",
    "shadcnTheme",
    "scopeNamespace",
    "styleCache",
    "stylesheets",
    "themeModes",
    "tokens",
    "typography",
];

/// Build-time keys, spelled as `serde_ignored` reports them. Used only to
/// answer "did you mean…"; the structs stay the authority for what is read.
const KNOWN_BUILD_KEYS: &[&str] = &[
    "aliases",
    "build.classScanner",
    "build.entry",
    "build.entrySource",
    "build.extraPackages",
    "build.frame",
    "build.frameInstall",
    "build.frameInstallSource",
    "build.frameLanguage",
    "build.frameSource",
    "build.framework",
    "build.plugins",
    "build.pluginsSource",
    "cssEngine",
    "cssEngineImports",
    "cssEngineImportsReplaceDefaults",
    "defines",
    "env",
    "install.installCommand",
    "install.installCwd",
    "install.packageManager",
    "install.runInstallScripts",
    "install.skipInstall",
    "install.registry",
    "install.workspaceBuildCommand",
    "install.verifyCommand",
    "name",
    "node.manager",
    "node.version",
    "pandaConfig",
    "peers",
    "resolveConditions",
    "scope",
    "scssLoadPaths",
    "scssShared",
    "slug",
    "source",
    "tailwind.build.config",
    "tailwind.build.content",
    "tailwind.build.globalsCss",
    "tailwind.build.mode",
    "unocss.build.config",
    "unocss.build.globalsCss",
    "unocss.build.presets",
    "unocss.build.safelist",
    "vueVersion",
];

/// Turn `serde_ignored`'s ignored-path list into user-facing warnings, one per
/// unrecognised key, with a "did you mean" whenever a known key is close
/// enough to be the intended one.
///
/// The near-miss half makes this actionable rather than merely true.
/// `tailwindMode` and `tailwind.build.mode` share no prefix and differ in
/// nesting depth, so no ordinary string distance connects them. The match is
/// on the last segment of a known path (`mode`, `globalsCss`, `config`), which
/// is the shape a flattened key takes when someone guesses.
fn unknown_key_warnings(ignored: &[String]) -> Vec<crate::importer::BuildWarning> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for path in ignored {
        // `serde_ignored` reports every element of an ignored sequence
        // separately; the root is what identifies the key.
        let root = path.split(['.', '[']).next().unwrap_or(path.as_str());
        if SERVER_OWNED_KEYS.contains(&root) {
            continue;
        }
        if seen.iter().any(|s| s == path) {
            continue;
        }
        seen.push(path.clone());
        let hint = suggest_known_key(path)
            .map(|k| format!(" Did you mean `{k}`?"))
            .unwrap_or_default();
        out.push(crate::importer::BuildWarning::new(
            "unknown_manifest_key",
            format!(
                "`statecraft.yaml` key `{path}` is not read by the build and was ignored.{hint} \
                 Nothing else reports this, so a manifest that names a real setting with the \
                 wrong spelling builds green and produces a different bundle."
            ),
        ));
    }
    out
}

/// `additionalModules:` on a design system whose bundle no longer shares the
/// canvas's CSS-in-JS pins (issue #280).
///
/// An `additionalModules` entry is a SEPARATE esm.sh build, and the URL the
/// editor constructs for it carries the full host externals list
/// (`reactAdditionalModuleLoads` in `src/adapters/resolver.ts`). So it still
/// resolves `styled-components` and Emotion to the canvas's pins, while the
/// main bundle now carries the repo's own copy — two instances of one styling
/// runtime, in one frame, with nothing saying so. An Emotion cache or a
/// `StyleSheetManager` created in one is invisible to the other.
///
/// Warn-only, and deliberately so: nothing on disk uses this combination (8 of
/// 8 `additionalModules` users are `kind: npm`, where nothing changed, and 0
/// of 23 live manifests declare it), so refusing a combination no one has
/// tried would be guessing. Every build this binary runs is a live one — see
/// the `source` field's comment — so no `kind` check is needed here.
fn additional_modules_warning(
    block: Option<&serde_yaml::Value>,
) -> Option<crate::importer::BuildWarning> {
    let block = block?;
    match block {
        serde_yaml::Value::Null => return None,
        serde_yaml::Value::Sequence(items) if items.is_empty() => return None,
        _ => {}
    }
    Some(crate::importer::BuildWarning::new(
        "additional_modules_not_shared",
        "`additionalModules:` loads companion packages from esm.sh at render time, built \
         against the canvas's full peer set — but this design system's own bundle now \
         carries the version its repo resolved for `styled-components`, Emotion, `clsx` \
         and the other styling packages. The two no longer share one instance, so a theme \
         or style cache created in one is invisible to the other. Nothing is refused and \
         the bundle ships. If the companion needs the same styling instance as your \
         components, import it from `build.entrySource:` instead — that compiles into the \
         same bundle. If it needs the canvas's version, pin that version with `peers:` so \
         both halves resolve to it."
            .to_string(),
    ))
}

/// Best known key for an unrecognised one, or `None` when nothing is close.
///
/// Two passes, cheapest first. A flattened guess (`tailwindMode` for
/// `tailwind.build.mode`) is caught by comparing against each known path's
/// last segment with its parent prefixes glued on (`tailwindbuildmode`,
/// `tailwindmode`, `buildmode`, `mode`), case-folded and stripped of
/// separators. A plain misspelling (`entrySrouce`) is caught by edit distance
/// against the full path.
fn suggest_known_key(unknown: &str) -> Option<&'static str> {
    let norm = |s: &str| -> String {
        s.chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase())
            .collect()
    };
    let target = norm(unknown);
    if target.is_empty() {
        return None;
    }
    for known in KNOWN_BUILD_KEYS {
        let segs: Vec<&str> = known.split('.').collect();
        // Every contiguous suffix of the segment list, glued: for
        // `tailwind.build.mode` that is `tailwindbuildmode`, `buildmode`,
        // `mode`. A guess that dropped the middle level matches the first;
        // one that dropped the namespace matches a later one.
        for start in 0..segs.len() {
            if norm(&segs[start..].join("")) == target {
                return Some(known);
            }
        }
        // …and the namespace glued straight onto the leaf, skipping the
        // middle: `tailwind` + `mode` = `tailwindmode`, which is the exact
        // shape of the five manifests in issue #256.
        if segs.len() > 2 {
            let glued = format!("{}{}", segs[0], segs[segs.len() - 1]);
            if norm(&glued) == target {
                return Some(known);
            }
        }
    }
    // Plain misspelling: closest known key within a third of its length.
    let mut best: Option<(usize, &'static str)> = None;
    for known in KNOWN_BUILD_KEYS {
        let d = edit_distance(&norm(known), &target);
        let budget = (norm(known).len() / 3).max(1);
        if d <= budget && best.map(|(bd, _)| d < bd).unwrap_or(true) {
            best = Some((d, known));
        }
    }
    best.map(|(_, k)| k)
}

/// A key the build genuinely knows, written where the build does not look for
/// it: `defines:` nested under `build:` rather than at the top level (issue
/// #258). Distinct from an unrecognised key, which warns: here the author's
/// intent is not in doubt, only the placement, so it is worth failing over.
///
/// The match is on the last segment, exactly: `build.defines` and `defines`
/// name the same setting, and nothing else in the manifest is spelled
/// `defines`. When two known keys share a leaf (`tailwind.build.config` and
/// `unocss.build.config`) the one sharing more leading segments with what was
/// written wins; a genuine tie is ambiguous and falls through to a warning,
/// because naming the wrong one of two engines sends the author to the wrong
/// block.
fn misplaced_key(unknown: &str) -> Option<&'static str> {
    let target = key_leaf(unknown);
    let mut best: Option<(usize, &'static str)> = None;
    let mut ambiguous = false;
    for known in KNOWN_BUILD_KEYS {
        if *known == unknown || key_leaf(known) != target {
            continue;
        }
        let shared = unknown
            .split('.')
            .zip(known.split('.'))
            .take_while(|(a, b)| a == b)
            .count();
        match best {
            Some((b, _)) if shared < b => {}
            Some((b, _)) if shared == b => ambiguous = true,
            _ => {
                best = Some((shared, known));
                ambiguous = false;
            }
        }
    }
    if ambiguous {
        None
    } else {
        best.map(|(_, k)| k)
    }
}

/// `serde_ignored`'s path for a key inside an `Option<T>` field carries a `?`
/// segment for the `Some` layer. `build:` is `Option<BuildRaw>`, so a stray
/// key under it arrives as `build.?.defines`. Nothing downstream wants that,
/// least of all a warning message quoting it back at the author.
fn normalise_ignored_path(path: &str) -> String {
    path.split('.')
        .filter(|seg| *seg != "?")
        .collect::<Vec<_>>()
        .join(".")
}

/// The prefixes of an ignored path that could be the ignored key.
///
/// `serde_ignored` reports a path per leaf, so a misplaced block arrives as
/// `build.defines[0].key` rather than `build.defines`, and the key that was
/// actually ignored is a prefix of what we are handed. Indices are stripped
/// and generation stops at the first indexed segment, since anything below it
/// is the ignored value's own shape, not a manifest key. Longest first, so the
/// most specific reading is tested before its parents.
fn ignored_key_prefixes(path: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut acc: Vec<&str> = Vec::new();
    for seg in path.split('.') {
        let indexed = seg.contains('[');
        let name = seg.split('[').next().unwrap_or(seg);
        if name.is_empty() {
            break;
        }
        acc.push(name);
        out.push(acc.join("."));
        if indexed {
            break;
        }
    }
    out.reverse();
    out
}

/// Is a dotted key present in the manifest document?
///
/// Only presence matters, so `[n]` indices are irrelevant: every known key is
/// addressed by map keys alone.
fn yaml_path_present(doc: &serde_yaml::Value, dotted: &str) -> bool {
    let mut node = doc;
    for seg in dotted.split('.') {
        match node.get(seg) {
            Some(next) if !next.is_null() => node = next,
            _ => return false,
        }
    }
    true
}

/// First misplaced key in an ignored-path list, as `(as written, correct)`.
///
/// Presence of the correctly-placed key separates a lost setting from a
/// harmless duplicate, and only the first is worth failing over. All 21
/// manifests in the Vue sweep carry a top-level `framework: vue` alongside the
/// `build.framework:` the build actually reads: redundant, ignored, already
/// warned about, and nothing is missing from the bundle because of it. Failing
/// those would be a false failure on every correct manifest we have.
fn first_misplaced_key(
    doc: &serde_yaml::Value,
    ignored: &[String],
) -> Option<(String, &'static str)> {
    for path in ignored {
        let root = path.split(['.', '[']).next().unwrap_or(path.as_str());
        if SERVER_OWNED_KEYS.contains(&root) {
            continue;
        }
        for candidate in ignored_key_prefixes(path) {
            if let Some(known) = misplaced_key(&candidate) {
                if yaml_path_present(doc, known) {
                    continue;
                }
                return Some((candidate, known));
            }
        }
    }
    None
}

/// Last segment of a dotted key path: the name the author actually wrote.
fn key_leaf(path: &str) -> &str {
    path.rsplit('.').next().unwrap_or(path)
}

/// "a top-level key" / "a `build:` key" — where a dotted path lives, in prose.
fn key_place(path: &str) -> String {
    match path.rsplit_once('.') {
        Some((parent, _)) => format!("a `{parent}:` key"),
        None => "a top-level key".to_string(),
    }
}

/// Levenshtein distance, two-row. Small inputs (key names), so the allocation
/// is irrelevant and the clarity is not.
fn edit_distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0usize; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let sub = prev[j] + usize::from(ca != cb);
            cur[j + 1] = sub.min(prev[j + 1] + 1).min(cur[j] + 1);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

/// Read + parse a manifest from disk. The build-block paths are
/// resolved + canonicalised against the manifest's directory; missing
/// files surface as typed errors so the CLI can render actionable
/// messages.
pub fn load_manifest(path: &Path) -> Result<Manifest, ManifestError> {
    load_manifest_with_root(path, None)
}

/// The top-level `slug:` of the manifest at `path`, trimmed, or `None` when it
/// is missing or blank. Parses the YAML the same way as [`load_manifest`] but
/// skips its path checks, so a manifest whose entry file is not built yet
/// still gives its slug. The editor's connect dialog uses it to fill the
/// design system's name.
pub fn read_slug(path: &Path) -> Result<Option<String>, ManifestError> {
    let yaml = std::fs::read_to_string(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => ManifestError::NotFound(path.to_path_buf()),
        _ => ManifestError::Read {
            path: path.to_path_buf(),
            source: e,
        },
    })?;
    let parsed: ManifestRaw = serde_yaml::from_str(&yaml).map_err(|e| ManifestError::Yaml {
        path: path.to_path_buf(),
        source: e,
    })?;
    Ok(parsed.slug.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
}

/// What a manifest declares for a code handoff's check. Only the YAML is
/// read, with no path checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffCheckDeclared {
    /// `install.verifyCommand`, trimmed. `None` when it is missing or blank.
    pub verify_command: Option<String>,
    /// True when `install.workspaceBuildCommand` is set. It builds the
    /// repository's packages before a bundle and is never the check.
    pub has_workspace_build_command: bool,
    /// The folder the packages are installed in: `install.installCwd`
    /// against the manifest's folder, or the manifest's folder.
    pub install_dir: PathBuf,
}

/// Read what the manifest at `path` declares for a handoff's check. `None`
/// when the file is missing or does not parse.
pub fn read_handoff_check(path: &Path) -> Option<HandoffCheckDeclared> {
    let yaml = std::fs::read_to_string(path).ok()?;
    let parsed: ManifestRaw = serde_yaml::from_str(&yaml).ok()?;
    let base = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let install = parsed.install;
    let trimmed = |v: Option<&String>| v.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    let verify_command = trimmed(install.as_ref().and_then(|i| i.verify_command.as_ref()));
    let has_workspace_build_command =
        trimmed(install.as_ref().and_then(|i| i.workspace_build_command.as_ref())).is_some();
    let install_dir = match install.as_ref().and_then(|i| i.install_cwd.as_deref()).map(str::trim) {
        Some(rel) if !rel.is_empty() && rel != "." => resolve_relative(&base, rel),
        _ => base,
    };
    Some(HandoffCheckDeclared { verify_command, has_workspace_build_command, install_dir })
}

/// As [`load_manifest`], but relative paths resolve against `root` when it is
/// given, rather than against the manifest's own directory. This lets the
/// manifest live outside the repository it describes, so a build can read a
/// user's folder without writing a file into it.
pub fn load_manifest_with_root(path: &Path, root: Option<&Path>) -> Result<Manifest, ManifestError> {
    let root = match root {
        Some(r) => Some(r.canonicalize().map_err(|e| ManifestError::Read {
            path: r.to_path_buf(),
            source: e,
        })?),
        None => None,
    };
    let abs = path.canonicalize().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => ManifestError::NotFound(path.to_path_buf()),
        _ => ManifestError::Read {
            path: path.to_path_buf(),
            source: e,
        },
    })?;

    let yaml = std::fs::read_to_string(&abs).map_err(|e| ManifestError::Read {
        path: abs.clone(),
        source: e,
    })?;

    // Deserialize through `serde_ignored` so every key the structs below do
    // not consume is reported by path. Serde is non-strict here on purpose,
    // since `ManifestRaw` is a partial view of a document the server's Zod
    // schema owns in full, and until 2026-09-03 that meant an invented key was
    // dropped in silence. Issue #256: five of 22 hand-written manifests in one
    // Vue batch wrote a flat `tailwindMode:` / `tailwindGlobalsCss:` where the
    // real spelling is nested under `tailwind: build:`. Tailwind was then
    // absent from those builds entirely, with the scratch `index.css` written
    // empty, no safelist and not even a preflight reset, and every one of them
    // reported `buildonly_ok`. `sakai-vue` went 900,696 → 1,104,629 bytes of
    // CSS on the one-line fix.
    //
    // `deny_unknown_fields` is the wrong tool: it would reject `components:`,
    // `tokens:`, `typography:` and the dozen other keys that legitimately
    // belong to the server. The structs stay the single source of truth for
    // what the build reads, [`SERVER_OWNED_KEYS`] names what the server reads,
    // and anything in neither list is a typo we can point at.
    let mut ignored: Vec<String> = Vec::new();
    let de = serde_yaml::Deserializer::from_str(&yaml);
    let parsed: ManifestRaw =
        serde_ignored::deserialize(de, |path| ignored.push(normalise_ignored_path(&path.to_string())))
            .map_err(|e| {
            ManifestError::Yaml {
                path: abs.clone(),
                source: e,
            }
        })?;
    // A key the build knows, in a place the build does not read, is not the
    // same failure as an unrecognised one and does not get the same treatment.
    // Issue #258: `defines:` nested under `build:` on
    // `youlaitech/vue3-element-admin` built green, passed the free-identifier
    // scan and reported `_status.md` clean. The only symptom was
    // `__APP_INFO__ is not defined` at canvas load, a full build cycle later.
    // An unrecognised key may be a future key this binary is too old to read
    // (version skew), so that stays a warning. A misplaced key is a mistake
    // with a known one-line fix, so it fails the way `autoImport:` does.
    let doc: serde_yaml::Value =
        serde_yaml::from_str(&yaml).unwrap_or(serde_yaml::Value::Null);
    if let Some((found, expected)) = first_misplaced_key(&doc, &ignored) {
        return Err(ManifestError::MisplacedKey {
            path: abs.clone(),
            found,
            expected,
        });
    }
    let mut warnings = unknown_key_warnings(&ignored);
    warnings.extend(additional_modules_warning(parsed.additional_modules.as_ref()));

    // `source:` belongs to the server rather than to us, but a publish is
    // the only thing that checks it today, which means a manifest can pass
    // the cheap shape check and be rejected minutes later after a full
    // install and build. It costs nothing to decide here.
    if let Some(source) = parsed.source.as_ref() {
        if !source_block_is_valid(source) {
            return Err(ManifestError::BadSource {
                path: abs.clone(),
                got: describe_source_block(source),
            });
        }
    }

    let build_raw = parsed.build.ok_or_else(|| ManifestError::MissingBuild {
        path: abs.clone(),
    })?;

    let framework = match build_raw.framework.as_str() {
        "react" => Framework::React,
        "vue" => Framework::Vue,
        other => {
            return Err(ManifestError::UnknownFramework {
                path: abs.clone(),
                got: other.to_string(),
            })
        }
    };

    // The manifest's parent directory is the resolution root for entry +
    // frame paths, unless the caller named a root. Absolute paths in the
    // manifest stay absolute.
    let manifest_dir = root
        .as_deref()
        .unwrap_or_else(|| abs.parent().unwrap_or_else(|| Path::new(".")));

    // `build.entry` is normally required to exist right now. The exception is a
    // manifest that also sets `install.workspaceBuildCommand` (issue #249):
    // that command's entire purpose is producing artifacts that do not exist
    // until it runs, so "let the library build itself, then bundle its `dist`"
    // was impossible to express, even though it is the best available strategy
    // for a monorepo whose own Vite config already handles its svgr/SCSS setup.
    // The check didn't move, it split: shape here, existence in the bundler
    // immediately after the workspace build command (`build_live_bundle`),
    // which is the first moment the answer can be true.
    let defer_entry_existence = parsed
        .install
        .as_ref()
        .and_then(|i| i.workspace_build_command.as_deref())
        .map(|c| !c.trim().is_empty())
        .unwrap_or(false);
    // Two routes to one entry, same rule as frame/frameSource. `entrySource`
    // is what lets a repo with no component barrel of its own be described
    // entirely by its manifest, instead of generating one into the working
    // tree from `workspaceBuildCommand`.
    let entry_source = build_raw
        .entry_source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let raw_entry = build_raw
        .entry
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if raw_entry.is_some() && entry_source.is_some() {
        return Err(ManifestError::EntryConflict { path: abs.clone() });
    }
    // `entry_abs` is a placeholder for the inline arm; the bundler replaces it
    // with the scratch module it synthesises and never reads this value.
    let entry_abs = match (raw_entry, entry_source.as_deref()) {
        (None, None) => return Err(ManifestError::EntryTargetMissing { path: abs.clone() }),
        (None, Some(_)) => manifest_dir.to_path_buf(),
        (Some(entry), _) => {
            let entry_resolved = resolve_relative(manifest_dir, entry);
            match entry_resolved.canonicalize() {
                Ok(p) => p,
                Err(_) if defer_entry_existence && entry_has_file_shape(entry) => {
                    // Resolve as far as the filesystem actually goes, so
                    // `entry_abs` stays symlink-consistent with `repo_root` /
                    // the scratch dir — `pathdiff_from` in the bundler is
                    // purely lexical and compares the two component-wise.
                    canonicalize_existing_prefix(&entry_resolved)
                }
                Err(_) => {
                    return Err(ManifestError::EntryMissing {
                        path: abs.clone(),
                        entry: entry.to_string(),
                        resolved: entry_resolved.clone(),
                    })
                }
            }
        }
    };

    // `frame:` (a path to an existing wrapper module) and `frameSource:`
    // (inline wrapper source the bundler writes into scratch) are two
    // routes to the same `frameComponent` export — accepting both at once
    // is ambiguous, so reject it before doing any path resolution.
    if build_raw.frame.is_some() && build_raw.frame_source.is_some() {
        return Err(ManifestError::FrameConflict { path: abs.clone() });
    }

    let frame_abs = match build_raw.frame.as_deref() {
        Some(frame) => {
            let resolved = resolve_relative(manifest_dir, frame);
            let canonical =
                resolved
                    .canonicalize()
                    .map_err(|_| ManifestError::FrameMissing {
                        path: abs.clone(),
                        frame: frame.to_string(),
                        resolved: resolved.clone(),
                    })?;
            Some(canonical)
        }
        None => None,
    };

    // Inline frame source carries through untouched — there's no file to
    // resolve. The bundler writes it into the scratch dir and rewrites
    // its repo-relative imports at build time.
    let frame_source = build_raw
        .frame_source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let frame_language = build_raw
        .frame_language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    // Same two-routes-to-one-export rule as `frame` / `frameSource`, for
    // the app-install half of the frame contract.
    if build_raw.frame_install.is_some() && build_raw.frame_install_source.is_some() {
        return Err(ManifestError::FrameInstallConflict { path: abs.clone() });
    }

    let frame_install_abs = match build_raw.frame_install.as_deref() {
        Some(frame_install) => {
            let resolved = resolve_relative(manifest_dir, frame_install);
            let canonical =
                resolved
                    .canonicalize()
                    .map_err(|_| ManifestError::FrameInstallMissing {
                        path: abs.clone(),
                        frame_install: frame_install.to_string(),
                        resolved: resolved.clone(),
                    })?;
            Some(canonical)
        }
        None => None,
    };

    let frame_install_source = build_raw
        .frame_install_source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if parsed.removed_auto_import.is_some() {
        return Err(ManifestError::RemovedAutoImport { path: abs.clone() });
    }

    // Extra Vite plugins — same two-routes-to-one-thing rule again.
    if build_raw.plugins.is_some() && build_raw.plugins_source.is_some() {
        return Err(ManifestError::PluginsConflict { path: abs.clone() });
    }

    let plugins_abs = match build_raw.plugins.as_deref() {
        Some(plugins) => {
            let resolved = resolve_relative(manifest_dir, plugins);
            let canonical = resolved
                .canonicalize()
                .map_err(|_| ManifestError::PluginsMissing {
                    path: abs.clone(),
                    plugins: plugins.to_string(),
                    resolved: resolved.clone(),
                })?;
            Some(canonical)
        }
        None => None,
    };

    let plugins_source = build_raw
        .plugins_source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    // Three of the inline source blocks are consumed by the generated bundle
    // barrel through their DEFAULT export. A named export instead is the
    // obvious reading — the bundle's export is called `installFrame`, so why
    // would you not write `export function installFrame` — and it fails with
    // `1 name imported but not exported: default`, minutes into a build,
    // naming a scratch file the author never wrote (issue #260).
    //
    // The manifest carries the source, so the shape is decidable here, for
    // nothing, and `--dry-run` catches it too. This REFUSES rather than warns,
    // on the same line as #258's misplaced-key error: an unrecognised key may
    // just mean a binary too old to read it, but a module we are about to
    // `export { default as … } from` either has a default export or the build
    // cannot work.
    //
    // `entrySource` is deliberately absent from the list: it is star-re-exported
    // (`export * from './import-entry.ts'`) and wants NAMED exports, so a
    // default there would be ignored rather than missing.
    let frame_source_language = frame_language
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| match framework {
            Framework::React => "tsx".to_string(),
            Framework::Vue => "vue".to_string(),
        });
    let default_export_checks: &[(Option<&str>, &'static str, &'static str, &'static str, &'static str)] = &[
        (
            frame_install_source.as_deref(),
            "frameInstallSource",
            "import-frame-install.ts",
            "export { default as installFrame } from './import-frame-install.ts'",
            "the app-install hook — `export default (app) => { app.use(…) }`",
        ),
        (
            // A `.vue` frame is exempt: an SFC's default export is implicit,
            // and a bare `<template>` block with no `<script>` at all is a
            // legitimate wrapper (KonomiTV, modoboa).
            if frame_source_language == "vue" { None } else { frame_source.as_deref() },
            "frameSource",
            "import-frame.tsx",
            "export { default as frameComponent } from './import-frame.tsx'",
            "the wrapper component — `export default ({ children }) => <Providers>{children}</Providers>`",
        ),
        (
            plugins_source.as_deref(),
            "pluginsSource",
            "statecraft.plugins.mjs",
            "import statecraftExtraPlugins from './statecraft.plugins.mjs'",
            "an ARRAY of Vite plugins — `export default [AutoImport({…}), Components({…})]`",
        ),
    ];
    for (source, key, file, reader, shape) in default_export_checks {
        let Some(source) = source else { continue };
        if crate::live_source::export_shape::has_default_export(source) {
            continue;
        }
        return Err(ManifestError::MissingDefaultExport {
            path: abs.clone(),
            key,
            file,
            reader,
            shape,
            binding: match *key {
                "frameInstallSource" => "installFrame",
                "frameSource" => "frameComponent",
                _ => "plugins",
            },
        });
    }

    // CSS-in-JS engine — normalise against the registry. `none` / empty
    // / absent collapse to `None` (no engine). Anything else has to be a
    // recognised id or we hard-error so a typo doesn't silently publish
    // without the plugin wired.
    //
    // UnoCSS gets a special-cased error AHEAD of the generic
    // unknown-id rejection: it's not a flat `cssEngine` value, it
    // rides a dedicated `unocss.build:` block (same shape as
    // Tailwind's `tailwind.build:`). Catching it here gives the
    // engineer a precise pointer rather than the generic
    // "supported engines:" list.
    if let Some(raw) = parsed.css_engine.as_deref() {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("unocss") {
            return Err(ManifestError::UnknownCssEngine {
                path: abs.clone(),
                got: trimmed.to_string(),
                supported: format!(
                    "{} (UnoCSS uses a dedicated `unocss:\\n  build:\\n    config: <path>` block, not the flat `cssEngine:` field)",
                    crate::importer::css_engines::engine_ids().join(" | "),
                ),
            });
        }
    }
    let css_engine = match parsed.css_engine.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
                None
            } else {
                crate::importer::css_engines::normalise_id(trimmed).map_err(|_| {
                    ManifestError::UnknownCssEngine {
                        path: abs.clone(),
                        got: trimmed.to_string(),
                        supported: crate::importer::css_engines::engine_ids().join(" | "),
                    }
                })?
            }
        }
        None => None,
    };

    // Tailwind build sub-block — resolve repo-relative paths against
    // the manifest directory and canonicalise so the bundler reads from
    // real files. Empty/absent globalsCss + missing config are allowed
    // here; the bundler's preflight at `build_live_bundle` enforces the
    // mode-specific requirements (v3 needs a config; v3/v4 both need at
    // least one globals path) with actionable error text.
    //
    // `tailwind.render:` (the editor's runtime block) is deliberately
    // ignored here — it's the row's concern. The publish path leaves it
    // intact when stripping CI-only blocks.
    let tailwind_build = match parsed.tailwind.and_then(|t| t.build) {
        Some(t) => {
            let mut resolved_globals: Vec<PathBuf> = Vec::new();
            for entry in t.globals_css {
                let resolved = resolve_relative(manifest_dir, &entry);
                let canonical =
                    resolved
                        .canonicalize()
                        .map_err(|_| ManifestError::TailwindGlobalsMissing {
                            path: abs.clone(),
                            globals_css: entry.clone(),
                            resolved: resolved.clone(),
                        })?;
                resolved_globals.push(canonical);
            }
            let resolved_config = match t.config.as_deref() {
                Some(cfg) if !cfg.trim().is_empty() => {
                    let resolved = resolve_relative(manifest_dir, cfg);
                    let canonical =
                        resolved
                            .canonicalize()
                            .map_err(|_| ManifestError::TailwindConfigMissing {
                                path: abs.clone(),
                                config: cfg.to_string(),
                                resolved: resolved.clone(),
                            })?;
                    Some(canonical)
                }
                _ => None,
            };
            // Resolve content globs against the manifest dir. Can't
            // canonicalise (globs include `**` etc.) — just turn
            // relative patterns into absolute strings via path-join.
            // Absolute patterns pass through unchanged.
            let resolved_content: Vec<String> = t
                .content
                .iter()
                .map(|pat| {
                    let p = Path::new(pat);
                    if p.is_absolute() {
                        pat.clone()
                    } else {
                        manifest_dir
                            .join(p)
                            .to_string_lossy()
                            .replace('\\', "/")
                    }
                })
                .collect();
            Some(ManifestTailwindBuild {
                mode: t.mode,
                globals_css: resolved_globals,
                config: resolved_config,
                content: resolved_content,
            })
        }
        None => None,
    };

    // UnoCSS sub-block. Repo-relative paths pass through as strings —
    // see the `ManifestUnocssBuild` doc comment for why we don't
    // canonicalise here. The flat `cssEngine: unocss` rejection is
    // handled upstream (before the registry normaliser), so by the
    // time we reach this block we either have an `unocss.build:`
    // sub-key or we don't.
    let unocss_build = parsed.unocss.and_then(|u| u.build).map(|u| ManifestUnocssBuild {
        config: u.config.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        globals_css: u.globals_css,
        presets: u.presets,
        safelist: u.safelist,
    });

    // Server-owned keys, read for warnings and for the UnoCSS safelist and for
    // nothing else — `SERVER_OWNED_KEYS` still lists all three, and the build
    // acts on none of them.
    let font_families: Vec<String> = parsed
        .fonts
        .iter()
        .filter_map(|f| f.family.as_ref())
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .collect();
    let has_stylesheets = parsed.stylesheets.iter().any(|s| !s.trim().is_empty());
    let runtime_style_cache = parsed
        .style_cache
        .as_ref()
        .and_then(|c| c.kind.as_deref())
        .is_some_and(|k| !k.trim().is_empty() && k.trim() != "none");
    let component_snippets: Vec<String> = parsed
        .components
        .iter()
        .filter_map(|c| c.snippet.clone())
        .collect();
    let mut unocss_extra_safelist: Vec<String> = unocss_build
        .as_ref()
        .map(|u| u.safelist.clone())
        .unwrap_or_default();
    unocss_extra_safelist
        .extend(crate::importer::utility_surface::icon_tokens_in(&component_snippets));
    unocss_extra_safelist.sort();
    unocss_extra_safelist.dedup();


    // Install block: validate the package-manager enum and that install-cwd
    // exists, then apply the rule that `installCommand` suppresses
    // `packageManager` and `skipInstall`, so the effective triple is identical
    // on the daemon and CI paths.
    let mut install = match parsed.install {
        Some(raw) => parse_install(&abs, manifest_dir, raw)?,
        None => ManifestInstall::default(),
    };
    for key in parsed.env.keys() {
        let valid = !key.is_empty()
            && !key.starts_with(|c: char| c.is_ascii_digit())
            && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !valid {
            return Err(ManifestError::BadEnvName { path: abs.clone(), got: key.clone() });
        }
    }
    install.env = parsed.env;
    install.node = match parsed.node {
        Some(raw) => Some(parse_node(&abs, raw)?),
        None => None,
    };

    // Aliases — validate each name (shared with the import-flow validator)
    // and confirm the path resolves to an existing file/dir against the
    // manifest dir. Stored as the original relative string; the bundler
    // re-resolves against its repo root (= manifest dir on both paths).
    let mut aliases: Vec<ManifestAlias> = Vec::with_capacity(parsed.aliases.len());
    for a in parsed.aliases {
        let name = a.name.trim().to_string();
        crate::live_source::init::validate_alias_name(&name).map_err(|e| {
            ManifestError::BadAliasName {
                path: abs.clone(),
                name: name.clone(),
                reason: e.to_string(),
            }
        })?;
        // Two routes to one target, same rule as `frame`/`frameSource` and
        // `plugins`/`pluginsSource` — but checked per entry, so the error
        // has to name which alias is ambiguous.
        let raw_path = a.path.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let raw_source = a.source.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let target = match (raw_path, raw_source) {
            (Some(_), Some(_)) => {
                return Err(ManifestError::AliasTargetConflict {
                    path: abs.clone(),
                    name: name.clone(),
                })
            }
            (None, None) => {
                return Err(ManifestError::AliasTargetMissing {
                    path: abs.clone(),
                    name: name.clone(),
                })
            }
            // Inline source has nothing on disk to check — we synthesise it
            // into the scratch at build time — so it skips the existence
            // check below AND the bundler's post-workspaceBuildCommand
            // re-check.
            (None, Some(src)) => crate::importer::bundler::AliasTarget::Source(src.to_string()),
            (Some(p), None) => {
                let resolved = resolve_relative(manifest_dir, p);
                // Existence is deferred past `workspaceBuildCommand`, exactly
                // as `build.entry` is (see `defer_entry_existence` above). An
                // alias is allowed to point at something that command
                // generates — the Nuxt shape needs precisely this (`#build` →
                // a copied `.nuxt/`) — and checking here rejected a config
                // that would have built. The bundler re-checks immediately
                // after the command runs, where the answer can be true.
                if !defer_entry_existence {
                    resolved
                        .canonicalize()
                        .map_err(|_| ManifestError::AliasPathMissing {
                            path: abs.clone(),
                            name: name.clone(),
                            alias_path: p.to_string(),
                            resolved: resolved.clone(),
                        })?;
                }
                crate::importer::bundler::AliasTarget::Path(p.to_string())
            }
        };
        aliases.push(ManifestAlias { name, target });
    }

    // resolveConditions — bare identifiers; trim + drop empties. No path
    // checks (these aren't paths).
    let resolve_conditions: Vec<String> = parsed
        .resolve_conditions
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // scssShared — every file must exist relative to the manifest dir.
    // Order is preserved: the bundler emits one `@import` per entry and Sass
    // cares (a mixin file that uses a function file has to come after it).
    let mut scss_shared: Vec<String> = Vec::new();
    for raw in parsed.scss_shared.into_vec() {
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let resolved = resolve_relative(manifest_dir, &trimmed);
        resolved
            .canonicalize()
            .map_err(|_| ManifestError::ScssSharedMissing {
                path: abs.clone(),
                scss_shared: trimmed.clone(),
                resolved: resolved.clone(),
            })?;
        scss_shared.push(trimmed);
    }

    // scssLoadPaths — directories, so a shared file's own bare `@use` resolves.
    let mut scss_load_paths: Vec<String> = Vec::new();
    for raw in parsed.scss_load_paths.into_vec() {
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let resolved = resolve_relative(manifest_dir, &trimmed);
        let canonical =
            resolved
                .canonicalize()
                .map_err(|_| ManifestError::ScssLoadPathMissing {
                    path: abs.clone(),
                    load_path: trimmed.clone(),
                    resolved: resolved.clone(),
                })?;
        if !canonical.is_dir() {
            return Err(ManifestError::ScssLoadPathMissing {
                path: abs.clone(),
                load_path: trimmed.clone(),
                resolved,
            });
        }
        scss_load_paths.push(trimmed);
    }

    // vueVersion — optional exact Vue pin. Trim, drop-if-empty, and guard the
    // character set: this string is interpolated raw into the scratch
    // `package.json` version field, so anything outside the semver charset
    // (digits, dots, `-`/`+` pre-release/build tags) is rejected here rather
    // than risking malformed JSON or an injection. Existence on npm is the
    // bundler's `assert_devdep_ranges_resolvable` preflight's job, not ours.
    let vue_version = match parsed.vue_version {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else if trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
            {
                // A pin can be well-formed and still unsupported. `2.7.16`
                // parses cleanly here and then fails deep in install or at
                // runtime with an error naming neither Vue nor the pin, so
                // reject it up front where we can say why. Only a leading
                // integer major is checked; a range or tag we cannot read falls
                // through.
                if let Some(major) = leading_major(&trimmed) {
                    if major < 3 {
                        return Err(ManifestError::UnsupportedVueMajor {
                            path: abs.clone(),
                            got: trimmed,
                            major,
                        });
                    }
                }
                Some(trimmed)
            } else {
                return Err(ManifestError::BadVueVersion {
                    path: abs.clone(),
                    got: trimmed,
                });
            }
        }
        None => None,
    };

    // peers — per-design-system importmap pins. Refused here, before install,
    // for the two failures that are otherwise invisible: a locked specifier
    // (the server's Zod refuses it too, but only after a full build has been
    // spent) and a non-esm.sh url (the canvas CSP blocks the fetch, so it dies
    // in a frame console nobody is watching). Later entry wins on a duplicate
    // specifier, same convention as `defines`.
    let mut peers: Vec<ManifestPeer> = Vec::with_capacity(parsed.peers.len());
    for pr in parsed.peers {
        let specifier = pr.specifier.trim().to_string();
        let url = pr.url.trim().to_string();
        if specifier.is_empty() {
            return Err(ManifestError::EmptyPeerField {
                path: abs.clone(),
                field: "specifier",
            });
        }
        if url.is_empty() {
            return Err(ManifestError::EmptyPeerField {
                path: abs.clone(),
                field: "url",
            });
        }
        if crate::importer::bundler::is_locked_peer_specifier(&specifier) {
            return Err(ManifestError::LockedPeerSpecifier {
                path: abs.clone(),
                specifier,
            });
        }
        if !url.starts_with("https://esm.sh/") {
            return Err(ManifestError::BadPeerUrl {
                path: abs.clone(),
                specifier,
                url,
            });
        }
        peers.retain(|existing: &ManifestPeer| existing.specifier != specifier);
        peers.push(ManifestPeer { specifier, url });
    }

    // defines — validate each key (shared with the import-flow validator);
    // value is opaque (JSON-encoded by the author). Later entry wins on a
    // duplicate key.
    let mut defines: Vec<ManifestDefine> = Vec::with_capacity(parsed.defines.len());
    for d in parsed.defines {
        let key = d.key.trim().to_string();
        crate::live_source::init::validate_define_key(&key).map_err(|e| {
            ManifestError::BadDefineKey {
                path: abs.clone(),
                key: key.clone(),
                reason: e.to_string(),
            }
        })?;
        // Validate the VALUE, not just the key. esbuild embeds it verbatim and
        // accepts a JSON literal or an entity name; anything else dies mid-build
        // with `Invalid define value`, minutes after install, naming a file in
        // node_modules rather than the manifest. The classic slip is a bare
        // version string — `value: 0.0.0` — which the agent docs warn about in
        // prose and which agents still get wrong. Decidable here in microseconds.
        let value = d.value.trim().to_string();
        if !define_value_is_valid(&value) {
            return Err(ManifestError::BadDefineValue {
                path: abs.clone(),
                key: key.clone(),
                value,
            });
        }
        defines.retain(|existing: &ManifestDefine| existing.key != key);
        defines.push(ManifestDefine { key, value });
    }

    // extraPackages — these land verbatim in the scratch's package.json, so a
    // malformed entry surfaces as an install failure with no line number.
    for (name, range) in &build_raw.extra_packages {
        let reason = if name.trim().is_empty() {
            Some("the package name is empty")
        } else if name.contains(char::is_whitespace) {
            Some("package names cannot contain whitespace")
        } else if range.trim().is_empty() {
            Some("the version range is empty")
        } else {
            None
        };
        if let Some(reason) = reason {
            return Err(ManifestError::BadExtraPackage {
                path: abs.clone(),
                name: name.clone(),
                reason: reason.to_string(),
            });
        }
    }

    let native = native_build_options(&abs, manifest_dir, &build_raw)?;

    let repo = parsed.repo.map(|r| validate_repo(&abs, r)).transpose()?;
    Ok(Manifest {
        warnings,
        path: abs,
        yaml,
        name: parsed.name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        slug: parsed.slug.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        repo,
        build: ManifestBuild {
            entry_abs,
            entry_source,
            framework,
            frame_abs,
            frame_source,
            frame_language,
            frame_install_abs,
            frame_install_source,
            plugins_abs,
            plugins_source,
            extra_packages: build_raw.extra_packages.clone(),
            native,
        },
        vue_version,
        peers,
        scope: parsed.scope.unwrap_or_default(),
        scope_namespace: parsed
            .scope_namespace
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        font_families,
        has_stylesheets,
        runtime_style_cache,
        provider_names: provider_names(&parsed.providers),
        unocss_extra_safelist,
        css_engine,
        panda_config: parsed.panda_config.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        css_engine_imports: parsed.css_engine_imports,
        css_engine_imports_replace_defaults: parsed.css_engine_imports_replace_defaults,
        tailwind_build,
        unocss_build,
        install,
        aliases,
        resolve_conditions,
        scss_shared,
        scss_load_paths,
        defines,
    })
}

/// Read `build.bundler` and the fields that go with it.
fn native_build_options(
    manifest_path: &Path,
    manifest_dir: &Path,
    build: &BuildRaw,
) -> Result<Option<crate::importer::native_build::NativeBuildOptions>, ManifestError> {
    use crate::importer::native_build::{BundlerChoice, NativeBuildOptions};
    let choice = match build.bundler.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => BundlerChoice::Legacy,
        Some(raw) => BundlerChoice::parse(raw).ok_or_else(|| ManifestError::UnknownBundler {
            path: manifest_path.to_path_buf(),
            got: raw.to_string(),
        })?,
    };
    if choice == BundlerChoice::Legacy {
        return Ok(None);
    }
    let existing = |field: &'static str, value: &str| -> Result<PathBuf, ManifestError> {
        let resolved = resolve_relative(manifest_dir, value);
        resolved.canonicalize().map_err(|_| ManifestError::BundlerPathMissing {
            path: manifest_path.to_path_buf(),
            field,
            value: value.to_string(),
            resolved: resolved.clone(),
        })
    };
    let config_root = match build.bundler_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(root) => existing("bundlerRoot", root)?,
        None => manifest_dir.to_path_buf(),
    };
    let config_file = match build.bundler_config.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(file) => Some(existing("bundlerConfig", file)?),
        None if choice.needs_config_file() => {
            return Err(ManifestError::BundlerConfigRequired {
                path: manifest_path.to_path_buf(),
                bundler: choice.as_str().to_string(),
            });
        }
        None => None,
    };
    let styles = build
        .styles
        .iter()
        .map(|s| {
            let s = s.trim();
            if manifest_dir.join(s).exists() || s.starts_with('.') || s.starts_with('/') {
                existing("styles", s)
            } else {
                // A package specifier, resolved by the bundler.
                Ok(PathBuf::from(s))
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    let filter = build.plugin_filter.as_ref();
    let dev_server_memory_mb = match build.dev_server_memory_mb {
        Some(mb) if mb < 256 => {
            return Err(ManifestError::BadDevServerMemory { path: manifest_path.to_path_buf(), got: mb })
        }
        other => other,
    };
    let class_scanner = match &build.class_scanner {
        None => None,
        Some(raw) => {
            let (tool, config) = match raw {
                ClassScannerRaw::Tool(t) => (t.trim().to_string(), None),
                ClassScannerRaw::Full { tool, config } => (tool.trim().to_string(), config.clone()),
            };
            if !matches!(tool.as_str(), "tailwind4" | "tailwind3" | "unocss" | "panda" | "none") {
                return Err(ManifestError::BadClassScanner { path: manifest_path.to_path_buf(), got: tool });
            }
            let config = match config.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(c) => Some(existing("classScanner.config", c)?.to_string_lossy().into_owned()),
                None => None,
            };
            Some(crate::importer::native_build::ClassScanner { tool, config })
        }
    };
    Ok(Some(NativeBuildOptions {
        bundler: choice,
        config_root,
        config_file,
        config_index: build.bundler_config_index.clone(),
        bundler_args: build.bundler_args.clone(),
        class_scanner,
        styles,
        plugin_exclude: filter.map(|f| f.exclude.clone()).unwrap_or_default(),
        dev_server_memory_mb,
    }))
}

/// Parse + validate the manifest's `node:` block. `version` is required.
/// `manager` is optional and must be one of the three supported. With a
/// manager the version must be exact (`22.12.0`), since the manager runs it.
/// Without one the version is only checked against the running Node, so
/// `22` or `22.12` is accepted too.
fn parse_node(abs: &Path, raw: NodeRaw) -> Result<crate::node_manager::NodeBlock, ManifestError> {
    let manager_raw = raw.manager.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    // YAML reads an unquoted `22.10` as the number 22.1, so a number is
    // refused rather than turned back into text.
    let version_raw = match raw.version {
        Some(serde_yaml::Value::Number(n)) => {
            return Err(ManifestError::NodeVersionNotQuoted { path: abs.to_path_buf(), got: n.to_string() });
        }
        Some(serde_yaml::Value::String(s)) => Some(s.trim().to_string()),
        _ => None,
    };
    let Some(version) = version_raw.filter(|s| !s.is_empty()) else {
        return Err(ManifestError::IncompleteNode { path: abs.to_path_buf() });
    };
    let manager = match manager_raw {
        Some(m) => Some(crate::node_manager::VersionManager::parse(&m).ok_or_else(|| {
            ManifestError::BadNodeManager { path: abs.to_path_buf(), got: m.clone() }
        })?),
        None => None,
    };
    let valid = match manager {
        Some(_) => crate::node_manager::is_full_version(&version),
        None => crate::node_manager::is_exact_version(&version) && !version.starts_with('v'),
    };
    if !valid {
        return Err(ManifestError::BadNodeVersion { path: abs.to_path_buf(), got: version });
    }
    Ok(crate::node_manager::NodeBlock { manager, version })
}

/// Parse + validate the manifest's `install:` block. Mirrors the
/// normalisation `statecraft import`'s old `validate_install_config` did
/// against the sidecar: trim strings, lowercase + enum-check the package
/// manager, confirm `installCwd` is an existing directory, and apply the
/// "installCommand suppresses packageManager + skipInstall" rule.
fn parse_install(
    abs: &Path,
    manifest_dir: &Path,
    raw: InstallRaw,
) -> Result<ManifestInstall, ManifestError> {
    let install_cwd = match raw.install_cwd {
        Some(s) => {
            let trimmed = s.trim().to_string();
            if trimmed.is_empty() || trimmed == "." || trimmed == "./" {
                None
            } else {
                let resolved = resolve_relative(manifest_dir, &trimmed);
                let canonical =
                    resolved
                        .canonicalize()
                        .map_err(|_| ManifestError::InstallCwdMissing {
                            path: abs.to_path_buf(),
                            install_cwd: trimmed.clone(),
                            resolved: resolved.clone(),
                        })?;
                if !canonical.is_dir() {
                    return Err(ManifestError::InstallCwdMissing {
                        path: abs.to_path_buf(),
                        install_cwd: trimmed.clone(),
                        resolved: canonical,
                    });
                }
                Some(trimmed)
            }
        }
        None => None,
    };

    let install_command = raw.install_command.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });

    // `pnpm` or `pnpm@12.3.4`. The version is used as given.
    let (package_manager, package_manager_version) = match raw.package_manager.map(|s| s.trim().to_string()) {
        Some(ref s) if s.is_empty() => (None, None),
        Some(s) => {
            let (name, version) = match s.split_once('@') {
                Some((n, v)) => (n.to_lowercase(), Some(v.to_string())),
                None => (s.to_lowercase(), None),
            };
            let version_ok = version.as_deref().map_or(true, |v| {
                !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
            });
            if !matches!(name.as_str(), "npm" | "pnpm" | "yarn" | "bun") || !version_ok {
                return Err(ManifestError::BadPackageManager {
                    path: abs.to_path_buf(),
                    got: s,
                });
            }
            (Some(name), version)
        }
        None => (None, None),
    };

    let workspace_build_command = raw.workspace_build_command.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });

    // installCommand is verbatim shell — it supersedes packageManager +
    // skipInstall (workspaceBuildCommand composes cleanly and survives).
    // Trim keys and values, and drop any pair that is empty on either side:
    // a blank registry URL would otherwise emit `--config.@x:registry=` and
    // fail the install for a reason the manifest does not show.
    let registry: std::collections::BTreeMap<String, String> = raw
        .registry
        .into_iter()
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .filter(|(k, v)| !k.is_empty() && !v.is_empty())
        .collect();

    if install_command.is_some() {
        return Ok(ManifestInstall {
            install_cwd,
            install_command,
            package_manager: None,
            package_manager_version: None,
            env: Default::default(),
            node: None,
            skip_install: false,
            run_install_scripts: raw.run_install_scripts,
            workspace_build_command,
            // `registry` deliberately survives `installCommand`, unlike
            // `packageManager` and `skipInstall`. Those two are decisions the
            // custom command has taken over; a registry redirect is not, and
            // it is still deliverable — as `npm_config_registry` for the
            // default entry. Suppressing it here would recreate the trap this
            // key exists to remove.
            registry,
        });
    }

    Ok(ManifestInstall {
        install_cwd,
        install_command,
        package_manager,
        package_manager_version,
        env: Default::default(),
        node: None,
        skip_install: raw.skip_install,
        run_install_scripts: raw.run_install_scripts,
        workspace_build_command,
        registry,
    })
}

/// Leading comment block `statecraft import` (and the tray wizard) seed
/// on a freshly-generated `statecraft.yaml`. MUST contain the phrases in
/// [`IMPORT_SEED_PREAMBLE_MARKERS`] so `eject` recognises + rewrites it
/// when an engineer switches the DS to the CI-publish flow.
pub const IMPORT_SEED_PREAMBLE: &str = "\
# Local design system. Statecraft rebuilds it from your repo each time you save.
#
# Statecraft builds your entry file and uploads the result to the server.
# Others use it from there. They do not need your repo or your computer.
#
# This file holds every build setting. Sync on this computer reads it at
# each rebuild, and `statecraft design-system publish` reads it in CI. Edit
# it and save, and Statecraft rebuilds. Add each component you export from
# the entry to `scope:` so the canvas can use it by name.";

/// Inputs to [`render_manifest_yaml`]. All build-shape config the
/// generate path collects (from CLI flags / the tray wizard) flows in
/// here; the emitter renders a full `statecraft.yaml` that round-trips
/// back through [`load_manifest`].
pub struct ManifestRenderArgs<'a> {
    pub name: &'a str,
    /// Top-level `slug:`, so `design-system add --manifest` and CI publish
    /// find the same design system. `None` leaves it out.
    pub slug: Option<&'a str>,
    /// `"react"` or `"vue"`.
    pub framework: &'a str,
    /// Manifest-dir-relative entry path (e.g. `./src/index.ts`).
    pub entry: &'a str,
    /// `build.bundler`: the repo's own bundler, such as `vite`. `None` uses
    /// the built-in bundler and leaves the key out.
    pub bundler: Option<&'a str>,
    /// `build.bundlerConfig`: manifest-dir-relative path to the bundler's
    /// config file.
    pub bundler_config: Option<&'a str>,
    pub frame: Option<&'a str>,
    pub frame_source: Option<&'a str>,
    pub frame_language: Option<&'a str>,
    /// Manifest-dir-relative path to a Vue app-install hook (`--frame-install`).
    pub frame_install: Option<&'a str>,
    /// Path to a module exporting an array of extra Vite plugins.
    pub plugins: Option<&'a str>,
    /// Inline plugin-array source. Mutually exclusive with `plugins`.
    pub plugins_source: Option<&'a str>,
    /// Extra scratch packages, name → semver range. Empty for every caller
    /// today (`live register` has no flag that produces one) — emitted anyway
    /// so a manifest written by this function round-trips through
    /// `load_manifest` unchanged whatever it carries.
    pub extra_packages: &'a std::collections::BTreeMap<String, String>,
    /// Optional exact Vue version pin (`--vue-version`). `None` → omit the
    /// `vueVersion:` key (host default applies). Only meaningful for Vue.
    pub vue_version: Option<&'a str>,
    /// Per-design-system importmap pins. Empty for every caller today — no CLI
    /// flag produces one — but emitted anyway, for the same reason
    /// `extra_packages` is: a manifest written by this function must round-trip
    /// through `load_manifest` unchanged whatever it carries, and
    /// `load_manifest` reads `peers:` as of issue #276.
    pub peers: &'a [ManifestPeer],
    pub install: &'a ManifestInstall,
    pub aliases: &'a [ManifestAlias],
    pub resolve_conditions: &'a [String],
    pub scss_shared: &'a [String],
    pub scss_load_paths: &'a [String],
    pub defines: &'a [ManifestDefine],
    /// `"v3"` / `"v4"` (None → no `tailwind.build:` block).
    pub tailwind_mode: Option<&'a str>,
    pub tailwind_globals_css: &'a [String],
    pub tailwind_config: Option<&'a str>,
    pub tailwind_content: &'a [String],
    pub css_engine: Option<&'a str>,
    pub panda_config: Option<&'a str>,
    pub css_engine_imports: &'a [String],
    pub css_engine_imports_replace_defaults: bool,
    pub unocss_config: Option<&'a str>,
    pub unocss_globals_css: &'a [String],
    pub unocss_presets: &'a [String],
}

/// Render a full `statecraft.yaml` from the generate-path inputs — the
/// inverse of [`load_manifest`]. Used by `statecraft import` (and the
/// tray wizard via `init_live`) when no `--manifest` is supplied: the
/// prompts/flags are rendered into a committed manifest the daemon then
/// reads on every rebuild (issue #49).
///
/// Emits only non-default sections. The build/install/CI blocks are the
/// same ones `strip_ci_only_blocks` removes before the row YAML is
/// stored, so the editor never sees them.
pub fn render_manifest_yaml(args: &ManifestRenderArgs) -> String {
    let mut out = String::new();
    out.push_str(IMPORT_SEED_PREAMBLE);
    out.push_str("\n\n");

    out.push_str(&format!("name: {}\n", yaml_scalar(args.name)));
    if let Some(slug) = args.slug {
        out.push_str(&format!("slug: {}\n", yaml_scalar(slug)));
    }
    // Top-level `framework:` for the editor's create-project picker (Vue
    // DSes only attach to Vue projects). React is the server default, so
    // emit only for non-react. `build.framework` below is always present.
    if args.framework != "react" {
        out.push_str(&format!("framework: {}\n", args.framework));
    }
    // Top-level `vueVersion:` — a SHARED key (survives strip_ci_only_blocks)
    // so it reaches both the build (scratch compiler pin) and the editor row
    // (canvas importmap). Omitted when unset → host default applies.
    if let Some(v) = args.vue_version {
        out.push_str(&format!("vueVersion: {}\n", yaml_scalar(v)));
    }
    // Top-level `peers:` — also SHARED, for the same reason: the build needs
    // the specifier (to externalise) and the row needs the url (to resolve).
    if !args.peers.is_empty() {
        out.push_str("peers:\n");
        for peer in args.peers {
            out.push_str(&format!("  - specifier: {}\n", yaml_scalar(&peer.specifier)));
            out.push_str(&format!("    url: {}\n", yaml_scalar(&peer.url)));
        }
    }
    out.push_str("source:\n  live: true\n\n");
    out.push_str("scope: []\n\n");

    // build: — required by load_manifest.
    out.push_str("build:\n");
    out.push_str(&format!("  framework: {}\n", args.framework));
    out.push_str(&format!("  entry: {}\n", yaml_scalar(args.entry)));
    if let Some(bundler) = args.bundler {
        out.push_str(&format!("  bundler: {}\n", yaml_scalar(bundler)));
    }
    if let Some(config) = args.bundler_config {
        out.push_str(&format!("  bundlerConfig: {}\n", yaml_scalar(config)));
    }
    if let Some(frame) = args.frame {
        out.push_str(&format!("  frame: {}\n", yaml_scalar(frame)));
    } else if let Some(src) = args.frame_source {
        push_block_scalar(&mut out, "frameSource", src, 2);
        if let Some(lang) = args.frame_language {
            out.push_str(&format!("  frameLanguage: {lang}\n"));
        }
    }
    if let Some(frame_install) = args.frame_install {
        out.push_str(&format!("  frameInstall: {}\n", yaml_scalar(frame_install)));
    }
    if let Some(plugins) = args.plugins {
        out.push_str(&format!("  plugins: {}\n", yaml_scalar(plugins)));
    } else if let Some(src) = args.plugins_source {
        push_block_scalar(&mut out, "pluginsSource", src, 2);
    }
    if !args.extra_packages.is_empty() {
        out.push_str("  extraPackages:\n");
        for (name, range) in args.extra_packages {
            out.push_str(&format!("    {}: {}\n", yaml_scalar(name), yaml_scalar(range)));
        }
    }

    // install: — only emit sub-keys that are set.
    let inst = args.install;
    if inst.install_cwd.is_some()
        || inst.install_command.is_some()
        || inst.package_manager.is_some()
        || inst.skip_install
        || inst.run_install_scripts
        || inst.workspace_build_command.is_some()
        || !inst.registry.is_empty()
    {
        out.push_str("install:\n");
        if let Some(cwd) = &inst.install_cwd {
            out.push_str(&format!("  installCwd: {}\n", yaml_scalar(cwd)));
        }
        if let Some(cmd) = &inst.install_command {
            out.push_str(&format!("  installCommand: {}\n", yaml_scalar(cmd)));
        }
        if let Some(pm) = &inst.package_manager {
            out.push_str(&format!("  packageManager: {pm}\n"));
        }
        if inst.skip_install {
            out.push_str("  skipInstall: true\n");
        }
        if inst.run_install_scripts {
            out.push_str("  runInstallScripts: true\n");
        }
        if let Some(cmd) = &inst.workspace_build_command {
            out.push_str(&format!("  workspaceBuildCommand: {}\n", yaml_scalar(cmd)));
        }
        if !inst.registry.is_empty() {
            out.push_str("  registry:\n");
            for (scope, url) in &inst.registry {
                out.push_str(&format!("    {}: {}\n", yaml_scalar(scope), yaml_scalar(url)));
            }
        }
    }

    // tailwind.build: — nested (matches load_manifest + the TS emitter).
    if let Some(mode) = args.tailwind_mode {
        out.push_str("tailwind:\n  build:\n");
        out.push_str(&format!("    mode: {mode}\n"));
        if !args.tailwind_globals_css.is_empty() {
            out.push_str("    globalsCss:\n");
            for g in args.tailwind_globals_css {
                out.push_str(&format!("      - {}\n", yaml_scalar(g)));
            }
        }
        if let Some(cfg) = args.tailwind_config {
            out.push_str(&format!("    config: {}\n", yaml_scalar(cfg)));
        }
        if !args.tailwind_content.is_empty() {
            out.push_str("    content:\n");
            for c in args.tailwind_content {
                out.push_str(&format!("      - {}\n", yaml_scalar(c)));
            }
        }
    }


    // unocss.build:
    if args.unocss_config.is_some()
        || !args.unocss_globals_css.is_empty()
        || !args.unocss_presets.is_empty()
    {
        out.push_str("unocss:\n  build:\n");
        if let Some(cfg) = args.unocss_config {
            out.push_str(&format!("    config: {}\n", yaml_scalar(cfg)));
        }
        if !args.unocss_globals_css.is_empty() {
            out.push_str("    globalsCss:\n");
            for g in args.unocss_globals_css {
                out.push_str(&format!("      - {}\n", yaml_scalar(g)));
            }
        }
        if !args.unocss_presets.is_empty() {
            out.push_str("    presets:\n");
            for p in args.unocss_presets {
                out.push_str(&format!("      - {p}\n"));
            }
        }
    }

    if let Some(engine) = args.css_engine {
        out.push_str(&format!("cssEngine: {engine}\n"));
    }
    if let Some(cfg) = args.panda_config {
        out.push_str(&format!("pandaConfig: {}\n", yaml_scalar(cfg)));
    }
    if !args.css_engine_imports.is_empty() {
        out.push_str("cssEngineImports:\n");
        for i in args.css_engine_imports {
            out.push_str(&format!("  - {}\n", yaml_scalar(i)));
        }
    }
    if args.css_engine_imports_replace_defaults {
        out.push_str("cssEngineImportsReplaceDefaults: true\n");
    }

    if !args.aliases.is_empty() {
        out.push_str("aliases:\n");
        for a in args.aliases {
            out.push_str(&format!("  - name: {}\n", yaml_scalar(&a.name)));
            match &a.target {
                crate::importer::bundler::AliasTarget::Path(p) => {
                    out.push_str(&format!("    path: {}\n", yaml_scalar(p)));
                }
                // Key at indent 4 (a sibling of `name:` under the `- ` item),
                // body at 6, which is `push_block_scalar`'s key_indent + 2.
                // Unreachable today, since `live register` has no flag that
                // produces a Source, but the enum makes handling it mandatory.
                crate::importer::bundler::AliasTarget::Source(src) => {
                    push_block_scalar(&mut out, "source", src, 4);
                }
            }
        }
    }
    if !args.resolve_conditions.is_empty() {
        out.push_str("resolveConditions:\n");
        for c in args.resolve_conditions {
            out.push_str(&format!("  - {}\n", yaml_scalar(c)));
        }
    }
    // One path stays a scalar — that's what most manifests are, and a
    // single-element sequence would read as churn to anyone diffing.
    match args.scss_shared {
        [] => {}
        [one] => out.push_str(&format!("scssShared: {}\n", yaml_scalar(one))),
        many => {
            out.push_str("scssShared:\n");
            for s in many {
                out.push_str(&format!("  - {}\n", yaml_scalar(s)));
            }
        }
    }
    if !args.scss_load_paths.is_empty() {
        out.push_str("scssLoadPaths:\n");
        for p in args.scss_load_paths {
            out.push_str(&format!("  - {}\n", yaml_scalar(p)));
        }
    }
    if !args.defines.is_empty() {
        out.push_str("defines:\n");
        for d in args.defines {
            out.push_str(&format!("  - key: {}\n", yaml_scalar(&d.key)));
            out.push_str(&format!("    value: {}\n", yaml_scalar(&d.value)));
        }
    }

    out
}

/// Emit a YAML scalar, quoting (via JSON, which is valid YAML
/// double-quoted form) when the value would otherwise be misparsed —
/// empty, leading/trailing space, or characters/words YAML treats
/// specially (`:`, `#`, `{`, quotes, `true`/`null`/numbers, etc.).
fn yaml_scalar(s: &str) -> String {
    let needs_quote = s.is_empty()
        || s != s.trim()
        || s.contains([':', '#', '{', '}', '[', ']', ',', '&', '*', '!', '|', '>', '\'', '"', '%', '@', '`', '\n'])
        || matches!(
            s.to_ascii_lowercase().as_str(),
            "true" | "false" | "null" | "yes" | "no" | "on" | "off" | "~"
        )
        || s.parse::<f64>().is_ok();
    if needs_quote {
        serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
    } else {
        s.to_string()
    }
}

/// Append a YAML literal block scalar (`key: |`) at `key_indent` spaces,
/// body indented two further. Used for `build.frameSource`.
fn push_block_scalar(out: &mut String, key: &str, value: &str, key_indent: usize) {
    let key_pad = " ".repeat(key_indent);
    let body_pad = " ".repeat(key_indent + 2);
    out.push_str(&format!("{key_pad}{key}: |\n"));
    for line in value.trim_end_matches('\n').split('\n') {
        if line.is_empty() {
            out.push('\n');
        } else {
            out.push_str(&format!("{body_pad}{line}\n"));
        }
    }
}

/// The shape check that stands in for the existence check when the entry is a
/// build artifact. Deliberately weak — it only rejects what could never name a
/// file (empty, or directory-shaped) — because anything stronger would be
/// guessing at a path we can't see yet. Real verification happens after the
/// workspace build command runs.
fn entry_has_file_shape(entry: &str) -> bool {
    let trimmed = entry.trim();
    if trimmed.is_empty() || trimmed.ends_with('/') || trimmed.ends_with('\\') {
        return false;
    }
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed);
    // A filename with an extension. `dist/index` isn't something Vite would
    // resolve as an entry either.
    matches!(base.rsplit_once('.'), Some((stem, ext)) if !stem.is_empty() && !ext.is_empty())
}


/// Does the top-level `source:` block match one of the five forms the
/// server's schema accepts (`src/adapters/yamlSchema.ts`, `SourceInputZ`)?
///
/// Mirrored rather than shared, because the schema lives in TypeScript and this
/// binary cannot reach it. Only the discriminator is checked; the server still
/// owns the rest (an `npm` source's `version:`, a `css` source's mappings) and
/// may reject more than this does. This catches the failure a hand-author hits
/// in practice: writing `kind: live`, which looks legal and is what every doc
/// and comment here calls these systems, but is not a form the schema has.
fn source_block_is_valid(source: &serde_yaml::Value) -> bool {
    let Some(map) = source.as_mapping() else {
        return false;
    };
    let flag = |k: &str| {
        map.get(serde_yaml::Value::String(k.to_string()))
            .and_then(|v| v.as_bool())
            == Some(true)
    };
    let named = |k: &str| {
        map.get(serde_yaml::Value::String(k.to_string()))
            .and_then(|v| v.as_str())
            .is_some_and(|v| !v.trim().is_empty())
    };
    [flag("live"), flag("none"), flag("css"), named("npm"), named("host")]
        .into_iter()
        .filter(|ok| *ok)
        .count()
        == 1
}

/// The `source:` block's keys, for the error message — so it says what was
/// written rather than only what should have been.
fn describe_source_block(source: &serde_yaml::Value) -> String {
    match source.as_mapping() {
        None => "not a block of key/value pairs".to_string(),
        Some(map) if map.is_empty() => "empty".to_string(),
        Some(map) => {
            let keys: Vec<String> = map
                .iter()
                .map(|(k, v)| match v.as_str() {
                    Some(s) => format!("{}: {}", k.as_str().unwrap_or("?"), s),
                    None => k.as_str().unwrap_or("?").to_string(),
                })
                .collect();
            keys.join(", ")
        }
    }
}

/// Would esbuild accept this as a `define` value?
///
/// Its contract is "an entity name or a JS literal", so accept anything that
/// parses as JSON (strings-with-quotes, numbers, booleans, null, objects,
/// arrays) or that looks like a dotted identifier path (`globalThis`,
/// `process.env.NODE_ENV`). Everything else — most commonly a bare version
/// string like `0.0.0` — is rejected at parse time rather than minutes into a
/// build.
fn define_value_is_valid(value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    if serde_json::from_str::<serde_json::Value>(value).is_ok() {
        return true;
    }
    value.split('.').all(|seg| {
        !seg.is_empty()
            && seg
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
    })
}

/// Read the leading integer major out of a version string (`3.5.13` → 3).
/// `None` when the string doesn't start with digits, which covers ranges and
/// dist-tags the caller deliberately lets through untouched.
fn leading_major(version: &str) -> Option<u32> {
    let digits: String = version.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

/// Canonicalize the deepest ancestor of `path` that exists, then re-join the
/// missing tail. Used for a build-artifact entry: gives an absolute, symlink-
/// resolved path for a file that isn't there yet, without inventing anything.
fn canonicalize_existing_prefix(path: &Path) -> PathBuf {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = path.to_path_buf();
    loop {
        if let Ok(real) = cursor.canonicalize() {
            let mut out = real;
            for seg in tail.iter().rev() {
                out.push(seg);
            }
            return out;
        }
        match (cursor.file_name().map(|n| n.to_os_string()), cursor.parent()) {
            (Some(name), Some(parent)) if !parent.as_os_str().is_empty() => {
                tail.push(name);
                cursor = parent.to_path_buf();
            }
            // Nothing on this path exists (or we walked off the top) — hand back
            // what we were given rather than an empty path.
            _ => return path.to_path_buf(),
        }
    }
}

fn resolve_relative(base: &Path, p: &str) -> PathBuf {
    let candidate = Path::new(p);
    if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    }
}

/// Owned bundle inputs derived from a [`Manifest`], shared by the desktop
/// daemon (`build_loop`) and CI publish (`publish.rs`) so the two paths
/// can never drift on how a manifest maps onto a `LiveBundleSpec` (issue
/// #49). The caller resolves `css_engine_id` against the registry and
/// assembles the borrowing `LiveBundleSpec` (which holds `&repo_root`,
/// `&defines`, etc).
pub struct ManifestBundleInputs {
    pub entry_abs: PathBuf,
    pub entry_source: Option<String>,
    pub frame_abs: Option<PathBuf>,
    pub frame_source: Option<String>,
    pub frame_language: Option<String>,
    pub frame_install_abs: Option<PathBuf>,
    pub frame_install_source: Option<String>,
    pub plugins_abs: Option<PathBuf>,
    pub plugins_source: Option<String>,
    pub extra_packages: std::collections::BTreeMap<String, String>,
    pub framework: Framework,
    /// Optional exact Vue version pin (manifest `vueVersion`). `None` →
    /// bundler falls back to `DEFAULT_VUE_VERSION`.
    pub vue_version: Option<String>,
    /// Specifiers from the manifest's top-level `peers:`. Appended to the
    /// rollup externals so the bundle emits a bare import the frame importmap
    /// can catch, instead of Vite inlining a private copy (issue #276).
    pub user_peers: Vec<String>,
    pub install: crate::importer::bundler::InstallOverrides,
    pub scss_shared: Vec<String>,
    pub scss_load_paths: Vec<String>,
    pub aliases: Vec<crate::importer::bundler::BundleAlias>,
    pub resolve_conditions: Vec<String>,
    pub tailwind_mode: crate::importer::bundler::TailwindMode,
    pub tailwind_globals_css: Vec<String>,
    pub tailwind_config: Option<String>,
    pub tailwind_content: Vec<String>,
    /// Resolved CSS-engine id (already registry-validated at load time);
    /// the caller does `css_engines::lookup` to get the `&'static` spec.
    pub css_engine_id: Option<String>,
    /// See [`Manifest::runtime_style_cache`].
    pub runtime_style_cache: bool,
    pub panda_config: Option<String>,
    pub css_engine_imports: Vec<String>,
    pub css_engine_imports_replace_defaults: bool,
    pub unocss_build: Option<crate::importer::bundler::UnocssBuildSpec>,
    pub defines: Vec<(String, String)>,
    pub native: Option<crate::importer::native_build::NativeBuildOptions>,
}

impl ManifestBundleInputs {
    /// The build spec for these inputs. Shared by the daemon's build loop,
    /// `statecraft publish` and `statecraft design-system serve`.
    pub fn live_spec<'a>(
        &'a self,
        repo_root: &'a std::path::Path,
        scratch: std::path::PathBuf,
        unocss_extra_safelist: Vec<String>,
        sourcemap: bool,
    ) -> crate::importer::bundler::LiveBundleSpec<'a> {
        crate::importer::bundler::LiveBundleSpec {
        repo_root,
        scratch,
        entry_abs: self.entry_abs.clone(),
        entry_source: self.entry_source.clone(),
        frame_abs: self.frame_abs.clone(),
        frame_source: self.frame_source.clone(),
        frame_language: self.frame_language.clone(),
        frame_install_abs: self.frame_install_abs.clone(),
        frame_install_source: self.frame_install_source.clone(),
        plugins_abs: self.plugins_abs.clone(),
        plugins_source: self.plugins_source.clone(),
        extra_packages: self.extra_packages.clone(),
        user_peers: &self.user_peers,
        framework: self.framework,
        vue_version: self.vue_version.clone(),
        install: self.install.clone(),
        scss_shared: self.scss_shared.clone(),
        scss_load_paths: self.scss_load_paths.clone(),
        aliases: self.aliases.clone(),
        resolve_conditions: self.resolve_conditions.clone(),
        tailwind_mode: self.tailwind_mode,
        tailwind_globals_css: self.tailwind_globals_css.clone(),
        tailwind_config: self.tailwind_config.clone(),
        tailwind_content: self.tailwind_content.clone(),
        css_engine: self.css_engine_id.as_deref().and_then(crate::importer::css_engines::lookup),
        runtime_style_cache: self.runtime_style_cache,
        panda_config: self.panda_config.clone(),
        css_engine_imports: self.css_engine_imports.clone(),
        css_engine_imports_replace_defaults: self.css_engine_imports_replace_defaults,
        unocss_build: self.unocss_build.clone(),
        unocss_extra_safelist,
        defines: &self.defines,
        sourcemap,
        native: self.native.clone(),
    }
    }
}

impl Manifest {
    /// The bundle inputs for a live build by the sync daemon, in Local mode
    /// or joined to a team server. A live build always builds the user's own
    /// folder, so it installs nothing and runs no workspace build there. A
    /// folder with no `node_modules` stops with the "Folder needs setting up"
    /// error, which names the command to run.
    pub fn live_build_inputs(&self) -> ManifestBundleInputs {
        let mut inputs = self.bundle_inputs();
        inputs.install.leave_repo_unchanged = true;
        inputs
    }

    /// Build the owned bundle inputs for this manifest. Lossy path→string
    /// conversion is safe on POSIX repos (non-UTF8 paths aren't supported
    /// elsewhere in the daemon).
    pub fn bundle_inputs(&self) -> ManifestBundleInputs {
        use crate::importer::bundler::{
            BundleAlias, InstallOverrides, PackageManager, TailwindMode, UnocssBuildSpec,
        };
        let install = InstallOverrides {
            install_cwd: self.install.install_cwd.clone(),
            install_command: self.install.install_command.clone(),
            package_manager: self
                .install
                .package_manager
                .as_deref()
                .and_then(PackageManager::from_str_opt),
            package_manager_version: self.install.package_manager_version.clone(),
            env: self.install.env.clone(),
            node: self.install.node.clone(),
            skip_install: self.install.skip_install,
            run_install_scripts: self.install.run_install_scripts,
            workspace_build_command: self.install.workspace_build_command.clone(),
            registry: self.install.registry.clone(),
            leave_repo_unchanged: false,
            statecraft_clone: false,
        };
        ManifestBundleInputs {
            entry_abs: self.build.entry_abs.clone(),
            entry_source: self.build.entry_source.clone(),
            frame_abs: self.build.frame_abs.clone(),
            frame_source: self.build.frame_source.clone(),
            frame_language: self.build.frame_language.clone(),
            frame_install_abs: self.build.frame_install_abs.clone(),
            frame_install_source: self.build.frame_install_source.clone(),
            plugins_abs: self.build.plugins_abs.clone(),
            plugins_source: self.build.plugins_source.clone(),
            extra_packages: self.build.extra_packages.clone(),
            framework: self.build.framework,
            vue_version: self.vue_version.clone(),
            user_peers: self.peers.iter().map(|p| p.specifier.clone()).collect(),
            install,
            scss_shared: self.scss_shared.clone(),
            scss_load_paths: self.scss_load_paths.clone(),
            aliases: self
                .aliases
                .iter()
                .enumerate()
                .map(|(index, a)| BundleAlias {
                    name: a.name.clone(),
                    target: a.target.clone(),
                    index,
                })
                .collect(),
            resolve_conditions: self.resolve_conditions.clone(),
            tailwind_mode: TailwindMode::from_sidecar(
                self.tailwind_build.as_ref().map(|t| t.mode.as_str()),
            ),
            tailwind_globals_css: self
                .tailwind_build
                .as_ref()
                .map(|t| {
                    t.globals_css
                        .iter()
                        .map(|p| p.to_string_lossy().into_owned())
                        .collect()
                })
                .unwrap_or_default(),
            tailwind_config: self
                .tailwind_build
                .as_ref()
                .and_then(|t| t.config.as_ref())
                .map(|p| p.to_string_lossy().into_owned()),
            tailwind_content: self
                .tailwind_build
                .as_ref()
                .map(|t| t.content.clone())
                .unwrap_or_default(),
            css_engine_id: self.css_engine.clone(),
            runtime_style_cache: self.runtime_style_cache,
            panda_config: self.panda_config.clone(),
            css_engine_imports: self.css_engine_imports.clone(),
            css_engine_imports_replace_defaults: self.css_engine_imports_replace_defaults,
            unocss_build: self.unocss_build.as_ref().map(|u| UnocssBuildSpec {
                config: u.config.clone(),
                globals_css: u.globals_css.clone(),
                presets: u.presets.clone(),
                safelist: u.safelist.clone(),
            }),
            defines: self
                .defines
                .iter()
                .map(|d| (d.key.clone(), d.value.clone()))
                .collect(),
            native: self.build.native.clone(),
        }
    }
}

/// Marker phrase the now-retired `statecraft eject` verb wrote above the
/// commented `build:` template it appended to ejected yamls. Detected here
/// so `strip_ci_only_blocks` still cleans those legacy preambles out of
/// existing yamls in customer repos when they pass through publish.
/// The verb itself is gone (publish now bootstraps the row); this back-
/// compat shim survives until those yamls are rewritten.
const EJECT_BUILD_COMMENT_MARKER: &str = "Added by `statecraft eject`";

/// Marker phrases that identify the leading comment block as the one
/// `statecraft import` seeds on a fresh `kind: live` row. We rewrite that
/// preamble during `eject` because its "daemon rebuilds on every save"
/// language describes the tray flow rather than the CI flow the engineer is
/// switching into. Engineer-authored leading comments, which match no marker,
/// are left alone.
const IMPORT_SEED_PREAMBLE_MARKERS: &[&str] = &[
    "Statecraft rebuilds it from your repo each time you save",
    "Continuously rebuilt from your repo",
    "Statecraft bundles your entry file with Vite on every save",
];

/// Replacement preamble for a CI-managed manifest. Describes the post-eject
/// workflow (commit → publish from CI → editor read-only) so the row's
/// YAML view in the editor doesn't mislead readers with daemon language.
pub const CI_MANIFEST_PREAMBLE: &str = "\
# Statecraft design-system manifest — committed to your repo and
# consumed by `statecraft design-system publish` from CI. On each publish the bundle
# at `build.entry` is rebuilt + uploaded, and this YAML body is written
# to the row's manifest. The web editor shows it read-only with a
# `Managed by CI` banner — edit this file (PR-reviewed) instead.
#
# Expose component names through `scope:` so they're available to state
# JSX on the canvas.";

/// Replace the import-generated preamble with the CI-flow preamble.
/// Only fires when the existing leading comment block matches one of the
/// known `statecraft import` marker phrases — engineer-authored leading
/// comments survive untouched.
pub fn rewrite_import_seed_preamble(yaml: &str) -> String {
    let lines: Vec<&str> = yaml.lines().collect();

    let mut header_end = 0;
    while header_end < lines.len() {
        let l = lines[header_end];
        if l.is_empty() || l.trim_start().starts_with('#') {
            header_end += 1;
        } else {
            break;
        }
    }
    if header_end == 0 {
        return yaml.to_string();
    }

    let header_text = lines[..header_end].join("\n");
    let has_marker = IMPORT_SEED_PREAMBLE_MARKERS
        .iter()
        .any(|m| header_text.contains(m));
    if !has_marker {
        return yaml.to_string();
    }

    let mut result = String::new();
    result.push_str(CI_MANIFEST_PREAMBLE);
    result.push('\n');
    // Blank separator between preamble and the YAML body. `header_end`
    // already consumed any blank lines that originally followed the
    // import-seed preamble, so we re-emit exactly one.
    if header_end < lines.len() {
        result.push('\n');
    }
    for l in &lines[header_end..] {
        result.push_str(l);
        result.push('\n');
    }
    if !yaml.ends_with('\n') && result.ends_with('\n') {
        result.pop();
    }
    result
}

impl Manifest {
    /// Where this manifest sits in its repository, when it names one.
    pub fn path_in_repo(&self) -> Option<String> {
        self.repo.as_ref().map(|r| r.manifest_path_in_repo(&self.path))
    }
}

impl ManifestRepo {
    /// Where the manifest file at `manifest` sits in the repository: its file
    /// name under `path`.
    pub fn manifest_path_in_repo(&self, manifest: &Path) -> String {
        let name = manifest
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "statecraft.yaml".to_string());
        match &self.path {
            Some(dir) => format!("{dir}/{name}"),
            None => name,
        }
    }
}

/// Check `repo.url` is a full repository address with a host and a path, and
/// trim the optional fields. Uses the server's address rules
/// ([`crate::git_address`]). Private hosts and SSH addresses pass here,
/// because the server decides whether it allows them.
fn validate_repo(path: &Path, repo: ManifestRepo) -> Result<ManifestRepo, ManifestError> {
    let url = repo.url.trim().to_string();
    let opts = crate::git_address::GitHostOptions { allow_private: true, allow_ssh: true };
    if let Err(e) = crate::git_address::parse_repo_address(&url, opts) {
        return Err(ManifestError::BadRepoUrl { path: path.to_path_buf(), got: repo.url, why: e.message });
    }
    let trimmed = |v: Option<String>| v.map(|s| s.trim().trim_matches('/').to_string()).filter(|s| !s.is_empty());
    Ok(ManifestRepo { url, branch: trimmed(repo.branch), path: trimmed(repo.path) })
}

/// Strip the top-level `build:` block (entry / framework / frame) from
/// a manifest YAML before it's uploaded to Backend. The block is repo-local
/// bundler configuration consumed by `statecraft publish`; persisting it
/// on the row exposes the engineer's bundle entry path to the editor's
/// read-only YAML view and tempts readers into thinking the runtime cares
/// about it. Keeping it out of the row keeps the published manifest
/// focused on DS-semantic fields (name, source, scope, components,
/// providers) and mirrors how `npm publish` strips dev-only fields.
///
/// Implementation: byte-faithful line scan rather than a serde roundtrip
/// so engineer-authored comments / formatting survive. Strips the
/// `build:` line itself and every following indented or blank line until
/// the next top-level key. If the immediately-preceding comment block
/// carries the eject marker phrase it's stripped too, so the resulting
/// YAML doesn't carry dangling "uncomment + fill in" instructions.
pub fn strip_build_block(yaml: &str) -> String {
    strip_top_level_block(yaml, "build")
}

/// Strip every CI-only block from a manifest before uploading the YAML
/// to the design system row.
///
/// Why: the daemon's build-time fields (`build`, `install`, `cssEngine`,
/// `pandaConfig`, `resolveConditions`, and the `tailwind.build:`
/// sub-block) describe HOW to produce the bundle and aren't acted on by
/// the editor. Keeping them out of the row keeps the published manifest
/// focused on DS-semantic fields. The sibling `tailwind.render:`
/// sub-block IS the row's concern (runtime Tailwind Play CDN config)
/// and survives the strip.
///
/// History: until 2026-05-18 the publish path stripped only `build:`.
/// That left CI-shape `tailwind:` blocks in the row, which the editor's
/// Zod rejected because its `tailwind.config` was a `Record` while CI's
/// was a string path. Issue #44 fixed the collision by splitting
/// `tailwind:` into `build:` + `render:` sub-blocks — now the editor
/// validates `tailwind.render` and the strip below drops just
/// `tailwind.build`, no shape conflict possible.
///
/// Order doesn't matter — the line-scan is independent across keys, and
/// the eject-marker preamble lives only above `build:`. Comments
/// elsewhere are preserved.
pub fn strip_ci_only_blocks(yaml: &str) -> String {
    const CI_ONLY: &[&str] = &[
        "build",
        "install",
        "cssEngine",
        "pandaConfig",
        "cssEngineImports",
        "cssEngineImportsReplaceDefaults",
        "resolveConditions",
        "aliases",
        "scssShared",
        "scssLoadPaths",
        "defines",
        // Saved with the design system as its repository, not as YAML.
        "repo",
        // Build-only: the editor's YAML schema has no notion of it, and
        // nothing on the canvas needs it.
        "node",
    ];
    let mut out = yaml.to_string();
    for key in CI_ONLY {
        out = strip_top_level_block(&out, key);
    }
    out = strip_nested_block(&out, "tailwind", "build");
    // UnoCSS is fully CI-only (no editor-runtime counterpart yet) —
    // strip the entire `unocss:` block including any nested `build:`.
    // If a `render:` sibling lands here later, drop this strip and
    // switch to `strip_nested_block("unocss", "build")` like Tailwind.
    out = strip_top_level_block(&out, "unocss");
    out
}

/// Strip a sub-block from inside a top-level YAML block. Used by
/// `strip_ci_only_blocks` to drop just `tailwind.build:` while leaving
/// the sibling `tailwind.render:` (and any block comments) intact.
///
/// Behaviour:
/// - Finds `<parent>:` at column 0 (skipping commented lines).
/// - Inside that block (lines indented past column 0), finds the first
///   `<child>:` at indent depth 2 (matching `strip_top_level_block`'s
///   single-key model — the YAML convention used by every manifest).
/// - Drops the `<child>:` line plus every following more-indented or
///   blank line until indentation pulls back to the child's level (a
///   sibling sub-key) or the parent block ends.
/// - If stripping leaves the parent with no remaining sub-keys, the
///   parent's own line is dropped too so we don't leave a dangling
///   `tailwind:` with nothing under it.
fn strip_nested_block(yaml: &str, parent: &str, child: &str) -> String {
    let parent_prefix = format!("{parent}:");
    let child_indent = "  ";
    let child_prefix = format!("{child_indent}{child}:");
    let lines: Vec<&str> = yaml.lines().collect();
    let Some(parent_idx) = lines
        .iter()
        .position(|l| l.starts_with(&parent_prefix) && !l.trim_start().starts_with('#'))
    else {
        return yaml.to_string();
    };

    // Find the end of the parent block (first column-0 non-blank
    // non-comment line after the parent header).
    let mut parent_end = parent_idx + 1;
    while parent_end < lines.len() {
        let l = lines[parent_end];
        if l.is_empty() || l.starts_with(' ') || l.starts_with('\t') {
            parent_end += 1;
        } else {
            break;
        }
    }

    // Locate the child sub-key inside the parent block.
    let child_idx = (parent_idx + 1..parent_end).find(|i| {
        let l = lines[*i];
        l.starts_with(&child_prefix) && !l.trim_start().starts_with('#')
    });
    let Some(child_idx) = child_idx else {
        return yaml.to_string();
    };

    // End of the child block: first line at indent <= child_indent that
    // isn't blank/comment within the parent block, or the parent's end.
    let mut child_end = child_idx + 1;
    while child_end < parent_end {
        let l = lines[child_end];
        if l.is_empty() {
            child_end += 1;
            continue;
        }
        // A more-indented line is part of the child block.
        if l.starts_with("    ") || l.starts_with("\t\t") {
            child_end += 1;
            continue;
        }
        // A line at the child's own indent — sibling sub-key or
        // comment in the parent block — ends the child block.
        break;
    }

    // Decide whether to also drop the parent header. The parent is
    // "empty" if every remaining line in [parent_idx+1, parent_end)
    // outside [child_idx, child_end) is blank or a comment.
    let parent_now_empty = (parent_idx + 1..parent_end)
        .filter(|i| !(child_idx..child_end).contains(i))
        .all(|i| {
            let l = lines[i];
            l.trim().is_empty() || l.trim_start().starts_with('#')
        });

    let drop_start = if parent_now_empty { parent_idx } else { child_idx };
    let drop_end = if parent_now_empty { parent_end } else { child_end };

    let mut kept: Vec<&str> = Vec::with_capacity(lines.len());
    for (i, l) in lines.iter().enumerate() {
        if i >= drop_start && i < drop_end {
            continue;
        }
        kept.push(l);
    }

    let trailing_newline = yaml.ends_with('\n');
    let mut result = kept.join("\n");
    if trailing_newline && !result.is_empty() {
        result.push('\n');
    }
    result
}

/// Strip a single top-level YAML block (the `<key>:` line plus all
/// subsequent indented or blank lines until the next top-level key).
///
/// The eject-marker preamble strip applies only to `build:` — that's
/// the only key the retired `statecraft eject` verb annotated with the
/// "Added by …" header. For other keys the preceding comment block is
/// preserved. Back-compat with legacy yamls; the verb itself is gone.
///
/// Implementation: byte-faithful line scan rather than a serde roundtrip
/// so engineer-authored comments / formatting survive.
fn strip_top_level_block(yaml: &str, key: &str) -> String {
    let key_prefix = format!("{key}:");
    let lines: Vec<&str> = yaml.lines().collect();
    let Some(block_idx) = lines
        .iter()
        .position(|l| l.starts_with(&key_prefix) && !l.trim_start().starts_with('#'))
    else {
        return yaml.to_string();
    };

    let mut end = block_idx + 1;
    while end < lines.len() {
        let l = lines[end];
        if l.is_empty() || l.starts_with(' ') || l.starts_with('\t') {
            end += 1;
        } else {
            break;
        }
    }

    let mut start = block_idx;
    if key == "build" {
        let mut preceding_block_start = block_idx;
        let mut has_eject_marker = false;
        let mut i = block_idx;
        while i > 0 {
            i -= 1;
            let l = lines[i];
            if l.is_empty() || l.trim_start().starts_with('#') {
                preceding_block_start = i;
                if l.contains(EJECT_BUILD_COMMENT_MARKER) {
                    has_eject_marker = true;
                }
            } else {
                break;
            }
        }
        if has_eject_marker {
            start = preceding_block_start;
        }
    }

    let mut result = String::new();
    for (idx, l) in lines.iter().enumerate() {
        if idx >= start && idx < end {
            continue;
        }
        result.push_str(l);
        result.push('\n');
    }
    if !yaml.ends_with('\n') && result.ends_with('\n') {
        result.pop();
    }
    result
}

/// A YAML field that accepts either one string or a list of them.
///
/// `scssShared` shipped as a single path and grew into a list (issue #249).
/// Widening it this way rather than with a new key means every manifest already
/// on disk — and every `scssShared: ./x.scss` line in the docs, in the tray's
/// stored config, and in the DS-import agent's prompt — keeps working with no
/// migration and no dual-field ambiguity about which one wins.
#[derive(Debug, Default, Deserialize)]
#[serde(untagged)]
enum StringOrVec {
    #[default]
    Absent,
    One(String),
    Many(Vec<String>),
}

impl StringOrVec {
    fn into_vec(self) -> Vec<String> {
        match self {
            StringOrVec::Absent => Vec::new(),
            StringOrVec::One(s) => vec![s],
            StringOrVec::Many(v) => v,
        }
    }
}

/// Internal serde shape — only carries the fields `load_manifest`
/// actually consumes. Other top-level keys (`source`, `components`,
/// `tokens`, etc.) deserialize into nothing here; full validation
/// happens in the TS schema when the YAML lands on the server.
#[derive(Debug, Deserialize)]
struct ManifestRaw {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    repo: Option<ManifestRepo>,
    build: Option<BuildRaw>,
    /// Top-level `vueVersion:` — optional exact Vue version pin (compiler +
    /// runtime). `None` falls back to the host default.
    #[serde(rename = "vueVersion", default)]
    vue_version: Option<String>,
    /// Top-level `peers:` — see `ManifestPeer`. Read since issue #276; before
    /// that it sat in `SERVER_OWNED_KEYS` and the build never saw it, so a
    /// declared peer was inlined into the bundle and its importmap entry
    /// resolved nothing.
    #[serde(default)]
    peers: Vec<PeerRaw>,
    #[serde(default)]
    scope: Option<Vec<String>>,
    /// Top-level `scopeNamespace:` — an alias that binds the WHOLE bundle
    /// module under one name. Server-owned like `components:`; read here for
    /// exactly one reason, the `scope_empty` warning. A manifest that declares
    /// a namespace has a working render scope with an empty `scope:` list, so
    /// warning about it would be a false positive.
    #[serde(rename = "scopeNamespace", default)]
    scope_namespace: Option<String>,
    /// Top-level CSS-in-JS engine selection. Mirrors the sidecar's
    /// `cssEngine` field for the desktop daemon's `kind: live` path.
    #[serde(rename = "cssEngine", default)]
    css_engine: Option<String>,
    /// Top-level Panda config path — required when `cssEngine: panda`.
    #[serde(rename = "pandaConfig", default)]
    panda_config: Option<String>,
    /// Top-level extra CSS engine imports. Empty when absent.
    #[serde(rename = "cssEngineImports", default)]
    css_engine_imports: Vec<String>,
    /// Top-level flag — when `true`, registry-default `entry_imports`
    /// are skipped and only `cssEngineImports` is prepended. Defaults
    /// to `false`.
    #[serde(rename = "cssEngineImportsReplaceDefaults", default)]
    css_engine_imports_replace_defaults: bool,
    /// Top-level Tailwind config wrapper. The `build:` sub-key carries
    /// the CI/build-time spec (paths + mode); the `render:` sub-key (not
    /// parsed here) is the editor's runtime Tailwind Play CDN block.
    /// Parsed verbatim from the manifest YAML; paths resolved against
    /// the manifest's parent dir in `load_manifest`.
    #[serde(default)]
    tailwind: Option<TailwindRaw>,
    /// Top-level UnoCSS wrapper, parallel in shape to `tailwind:`. The
    /// `build:` sub-key carries the CI/build-time config; no sibling
    /// `render:` block exists today (UnoCSS doesn't have an editor-side
    /// Play CDN counterpart), but the wrapper shape keeps the
    /// extension path open.
    #[serde(default)]
    unocss: Option<UnocssRaw>,
    install: Option<InstallRaw>,
    /// Top-level `env:` map, set on every process the build starts.
    #[serde(default)]
    env: std::collections::BTreeMap<String, String>,
    /// Top-level `node:` block: version manager and exact Node version.
    #[serde(default)]
    node: Option<NodeRaw>,
    /// Top-level `aliases:` list — Vite resolve.alias entries.
    #[serde(default)]
    aliases: Vec<AliasRaw>,
    /// Top-level `resolveConditions:` list.
    /// Detector only. `autoImport:` was replaced by `build.pluginsSource`
    /// and is rejected rather than ignored: serde is non-strict here, so an
    /// unknown key is dropped silently, and a manifest still carrying this
    /// block would build green with every identifier the plugins were meant
    /// to inject left as a free variable — the exact failure the block
    /// existed to prevent. Measured on a stale vue3-element-admin manifest:
    /// 53 free identifiers, no error anywhere.
    #[serde(rename = "autoImport", default)]
    removed_auto_import: Option<serde_yaml::Value>,
    #[serde(rename = "resolveConditions", default)]
    resolve_conditions: Vec<String>,
    /// Top-level `scssShared:` SCSS additionalData path(s) — one path or
    /// a list of them.
    #[serde(rename = "scssShared", default)]
    scss_shared: StringOrVec,
    /// Top-level `scssLoadPaths:` — directories on Sass's load path.
    #[serde(rename = "scssLoadPaths", default)]
    scss_load_paths: StringOrVec,
    /// Top-level `defines:` list — Vite define entries.
    #[serde(default)]
    defines: Vec<DefineRaw>,
    /// Top-level `source:` block. The CLI does not USE it — every build
    /// this binary runs is a live one — but it is the field the server's
    /// schema is strictest about, and the one most likely to be wrong in
    /// a hand-written manifest, because every doc and comment in this
    /// codebase calls these "`kind: live` design systems" while the wire
    /// form is `live: true`. Parsed here only so `--dry-run` can say so
    /// before a publish does.
    #[serde(default)]
    source: Option<serde_yaml::Value>,
    /// Server-owned, read for the not-shared warning only (issue #280).
    ///
    /// Typed as an opaque value rather than a real struct for the same reason
    /// as `source` and `autoImport` above: the build does not use it, and a
    /// typed shape would make `load_manifest` hard-fail on a manifest that
    /// spelled the block differently. This must warn, never refuse.
    #[serde(rename = "additionalModules", default)]
    additional_modules: Option<serde_yaml::Value>,
    /// Server-owned, read for the missing-face warning only — see
    /// `Manifest::font_families`.
    #[serde(default)]
    fonts: Vec<FontRaw>,
    /// Server-owned, read for the missing-face warning only.
    #[serde(default)]
    stylesheets: Vec<String>,
    /// Server-owned, read so the empty-CSS warning skips CSS-in-JS libraries.
    #[serde(rename = "styleCache", default)]
    style_cache: Option<StyleCacheRaw>,
    /// Server-owned, read so the scope warning skips names only providers use.
    #[serde(default)]
    providers: Vec<serde_yaml::Value>,
    /// Server-owned, read so `components[].snippet` can contribute icon
    /// utility classes to the UnoCSS safelist.
    #[serde(default)]
    components: Vec<ComponentRaw>,
}

#[derive(Debug, Deserialize)]
struct InstallRaw {
    #[serde(rename = "installCwd", default)]
    install_cwd: Option<String>,
    #[serde(rename = "installCommand", default)]
    install_command: Option<String>,
    #[serde(rename = "packageManager", default)]
    package_manager: Option<String>,
    #[serde(rename = "skipInstall", default)]
    skip_install: bool,
    #[serde(rename = "runInstallScripts", default)]
    run_install_scripts: bool,
    #[serde(rename = "workspaceBuildCommand", default)]
    workspace_build_command: Option<String>,
    /// The command a handoff runs to check the agent's change. The build
    /// does not run it. See [`read_handoff_check`].
    #[serde(rename = "verifyCommand", default)]
    verify_command: Option<String>,
    /// Scope → registry URL. `default` (or `*`) sets the base registry.
    #[serde(default)]
    registry: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct NodeRaw {
    #[serde(default)]
    manager: Option<String>,
    /// A value rather than a string, so an unquoted `version: 22.10`, which YAML
    /// reads as a number, gets the "put it in quotes" message.
    #[serde(default)]
    version: Option<serde_yaml::Value>,
}

#[derive(Debug, Deserialize)]
struct PeerRaw {
    specifier: String,
    url: String,
}

#[derive(Debug, Deserialize)]
struct AliasRaw {
    name: String,
    /// Repo-relative path. Mutually exclusive with `source`.
    #[serde(default)]
    path: Option<String>,
    /// Inline module source, written into the scratch. Mutually exclusive
    /// with `path`. Exists so a shim never has to be generated into the
    /// user's working tree — a repo plus its `statecraft.yaml` should be a
    /// complete description of the build.
    #[serde(default)]
    source: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DefineRaw {
    key: String,
    value: String,
}



/// One entry of the server-owned top-level `fonts:` block. Only `family` is
/// read here; the editor's Zod schema owns the rest of the shape.
#[derive(Debug, Deserialize)]
struct FontRaw {
    #[serde(default)]
    family: Option<String>,
}

/// One entry of the server-owned top-level `components:` block. Only `snippet`
/// is read here, and only to harvest icon classes out of it.
#[derive(Debug, Deserialize)]
struct ComponentRaw {
    #[serde(default)]
    snippet: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UnocssRaw {
    #[serde(default)]
    build: Option<UnocssBuildRaw>,
}

#[derive(Debug, Deserialize)]
struct UnocssBuildRaw {
    #[serde(default)]
    config: Option<String>,
    #[serde(rename = "globalsCss", default)]
    globals_css: Vec<String>,
    #[serde(default)]
    presets: Vec<String>,
    #[serde(default)]
    safelist: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct BuildRaw {
    /// Optional only because `entrySource` can supply it inline; exactly one
    /// of the two must be present.
    #[serde(default)]
    entry: Option<String>,
    framework: String,
    frame: Option<String>,
    /// Inline frame wrapper source — an alternative to `frame` (a path)
    /// for when no suitable wrapper file exists in the repo to point at.
    /// The bundler writes this verbatim into the scratch dir and
    /// re-exports its default as `frameComponent`, identical to the
    /// path-based `frame`. Mutually exclusive with `frame`. Relative
    /// imports inside the source are resolved against the repo root.
    /// Used by the DS-import agent, which authors a small provider /
    /// global-CSS wrapper when the styling context is scattered across
    /// the app and there's no single module to reference.
    #[serde(rename = "frameSource", default)]
    frame_source: Option<String>,
    /// Language of `frameSource`, picking the scratch file's extension:
    /// `tsx` / `jsx` → React, `vue` → a Vue SFC. Defaults from the
    /// build's `framework` when absent (React → `tsx`, Vue → `vue`).
    #[serde(rename = "frameLanguage", default)]
    frame_language: Option<String>,
    /// Inline entry module source — the barrel, written into the scratch.
    /// Mutually exclusive with `entry`.
    ///
    /// The bundle barrel star-re-exports it (`export * from
    /// './import-entry.ts'`), so this wants NAMED exports and no default. Two
    /// consequences worth knowing before authoring one: a `default` here is
    /// ignored rather than missing, and a name carried by two `export *` lines
    /// is DROPPED rather than merged — per the ESM spec an ambiguous star
    /// re-export is excluded, so `export * from 'naive-ui'` beside
    /// `export * from './src/components/Modal'` silently loses the `useModal`
    /// the author wanted (issue #261). Re-export a colliding name explicitly.
    #[serde(rename = "entrySource", default)]
    entry_source: Option<String>,
    /// Repo-relative path to a Vue app-install hook — a module whose
    /// default export is `(app) => void`, re-exported by the bundle as
    /// `installFrame` and called on the frame's app before it mounts.
    /// This is the app-level half of the frame contract: `frame` wraps
    /// the template, `frameInstall` gets the `app`. Libraries that
    /// install as a plugin rather than a wrapper component — Vuetify's
    /// `createVuetify()`, PrimeVue, vue-i18n — need this; a wrapper
    /// component cannot call `app.use()`.
    #[serde(rename = "frameInstall", default)]
    frame_install: Option<String>,
    /// Inline app-install hook source — an alternative to
    /// `frameInstall` (a path), mirroring `frameSource`. Mutually
    /// exclusive with `frameInstall`.
    ///
    /// **It must DEFAULT-export the hook** — the barrel reads it as
    /// `export { default as installFrame } from './import-frame-install.ts'`,
    /// so a named `export function installFrame` is not read at all
    /// (`ManifestError::MissingDefaultExport`, issue #260).
    #[serde(rename = "frameInstallSource", default)]
    frame_install_source: Option<String>,
    /// Repo-relative path to a module whose default export is an array
    /// of Vite plugins, spread into our generated config after the
    /// framework plugin. For a transform the repo's build applies and
    /// ours doesn't.
    #[serde(default)]
    plugins: Option<String>,
    /// Inline plugin-array source — an alternative to `plugins` (a
    /// path), mirroring `frameSource`. Mutually exclusive with
    /// `plugins`.
    #[serde(rename = "pluginsSource", default)]
    plugins_source: Option<String>,
    /// Extra scratch devDependencies, name → semver range.
    #[serde(rename = "extraPackages", default)]
    extra_packages: std::collections::BTreeMap<String, String>,
    /// Which bundler builds the design system: `legacy` (the built-in
    /// bundler, the default) or one of the repo's own bundlers. See
    /// `importer::native_build`.
    #[serde(default)]
    bundler: Option<String>,
    /// The repo's bundler config file, relative to the manifest.
    #[serde(rename = "bundlerConfig", default)]
    bundler_config: Option<String>,
    /// Which config to use when the config file exports a list (a number,
    /// counting from 0) or an object of configurations (a key).
    #[serde(rename = "bundlerConfigIndex", default)]
    bundler_config_index: Option<crate::importer::native_build::ConfigSelect>,
    /// Extra command-line arguments for the repo's bundler config, added
    /// after the command Statecraft runs, such as `webpack --mode production`.
    #[serde(rename = "bundlerArgs", default)]
    bundler_args: Vec<String>,
    /// The tool that finds class names in frames: `tailwind4`, `tailwind3`
    /// or `none`, or `{ tool, config }`.
    #[serde(rename = "classScanner", default)]
    class_scanner: Option<ClassScannerRaw>,
    /// Directory to search for the bundler config, relative to the manifest.
    #[serde(rename = "bundlerRoot", default)]
    bundler_root: Option<String>,
    /// Global stylesheets the bundle imports: files relative to the manifest,
    /// or package specifiers such as `@fontsource/inter`. An app usually
    /// imports these in its own entry file, which the bundle does not use.
    #[serde(default)]
    styles: Vec<String>,
    /// Plugins in the repo's bundler config to leave out of the build.
    #[serde(rename = "pluginFilter", default)]
    plugin_filter: Option<PluginFilterRaw>,
    /// Most memory, in megabytes, the dev server's Node process may use for
    /// JavaScript. Absent leaves Node's own default.
    #[serde(rename = "devServerMemoryMb", default)]
    dev_server_memory_mb: Option<u64>,
}

/// The bundle exports `providers` names. See [`Manifest::provider_names`].
fn provider_names(providers: &[serde_yaml::Value]) -> Vec<String> {
    fn walk(v: &serde_yaml::Value, out: &mut Vec<String>) {
        match v {
            serde_yaml::Value::Mapping(map) => {
                for (k, val) in map {
                    let key = k.as_str().unwrap_or_default();
                    if matches!(key, "import" | "$ref" | "$factory") {
                        if let Some(name) = val.as_str().and_then(|s| s.split('.').next()) {
                            if !name.is_empty() && !out.iter().any(|n| n == name) {
                                out.push(name.to_string());
                            }
                        }
                    }
                    walk(val, out);
                }
            }
            serde_yaml::Value::Sequence(items) => items.iter().for_each(|i| walk(i, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    providers.iter().for_each(|p| walk(p, &mut out));
    out
}

#[derive(Debug, Deserialize)]
struct StyleCacheRaw {
    #[serde(default)]
    kind: Option<String>,
}

/// `build.classScanner`: a tool name, or the name with the tool's config file.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ClassScannerRaw {
    Tool(String),
    Full {
        tool: String,
        #[serde(default)]
        config: Option<String>,
    },
}

#[derive(Debug, Default, Deserialize)]
struct PluginFilterRaw {
    #[serde(default)]
    exclude: Vec<String>,
}

/// Wrapper for the top-level `tailwind:` block. Only `build` is
/// consumed by the CI publish path; `render` is opaque YAML that the
/// publish strip leaves intact on its way to the row.
#[derive(Debug, Deserialize)]
struct TailwindRaw {
    #[serde(default)]
    build: Option<TailwindBuildRaw>,
    /// Captured but unused — keeps serde from complaining if the manifest
    /// also carries a `render:` block (e.g. when an author paste-copies
    /// the runtime block from the editor for use as a single source of
    /// truth). Stays opaque so we don't double-define the editor schema.
    #[serde(default)]
    #[allow(dead_code)]
    render: Option<serde_yaml::Value>,
}

#[derive(Debug, Deserialize)]
struct TailwindBuildRaw {
    mode: String,
    #[serde(rename = "globalsCss", default)]
    globals_css: Vec<String>,
    #[serde(default)]
    config: Option<String>,
    /// Optional content glob array. Strings — not paths — because the
    /// patterns include `**` segments that can't be canonicalised.
    /// Resolved against the manifest's directory at load time so
    /// downstream code sees absolute globs.
    #[serde(default)]
    content: Vec<String>,
}

#[cfg(test)]
mod unknown_key_tests {
    use super::*;

    /// The five manifests from issue #256. Each flattened a real nested key, so
    /// the suggestion has to name the nested spelling. A bare "unknown key"
    /// would leave the author where they started.
    #[test]
    fn flattened_keys_suggest_their_nested_spelling() {
        assert_eq!(suggest_known_key("tailwindMode"), Some("tailwind.build.mode"));
        assert_eq!(
            suggest_known_key("tailwindGlobalsCss"),
            Some("tailwind.build.globalsCss")
        );
        assert_eq!(suggest_known_key("tailwindConfig"), Some("tailwind.build.config"));
        assert_eq!(suggest_known_key("unocssConfig"), Some("unocss.build.config"));
        // The `build.` namespace dropped rather than flattened.
        assert_eq!(suggest_known_key("entrySource"), Some("build.entrySource"));
        assert_eq!(suggest_known_key("installCwd"), Some("install.installCwd"));
    }

    #[test]
    fn plain_misspellings_are_caught_by_distance() {
        assert_eq!(suggest_known_key("build.entrySrouce"), Some("build.entrySource"));
        assert_eq!(suggest_known_key("scssShaerd"), Some("scssShared"));
    }

    /// A key that is nothing like a real one gets a warning with no suggestion.
    /// A wrong "did you mean" costs more than none.
    #[test]
    fn unrelated_keys_get_no_suggestion() {
        assert_eq!(suggest_known_key("bananas"), None);
        assert_eq!(suggest_known_key("myCustomThing"), None);
    }

    /// The keys the server owns are not mistakes. Warning about `components:`
    /// on every build would train the reader to ignore the whole section,
    /// which costs us the one warning that matters.
    #[test]
    fn server_owned_keys_are_not_warned_about() {
        let ignored: Vec<String> = [
            "components", "components[0].label", "tokens", "typography",
            "docs", "styleCache", "themeModes",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert!(unknown_key_warnings(&ignored).is_empty());
    }

    #[test]
    fn unknown_key_warning_names_the_key_and_the_fix() {
        let w = unknown_key_warnings(&["tailwindMode".to_string()]);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].code, "unknown_manifest_key");
        assert!(w[0].message.contains("tailwindMode"), "{}", w[0].message);
        assert!(
            w[0].message.contains("tailwind.build.mode"),
            "{}",
            w[0].message
        );
    }

    /// Issue #258. A real key in the wrong block is named as such, with the
    /// place it belongs — "unknown key `build.defines`" would be true and
    /// useless, since the author already believes `defines` is a real key.
    #[test]
    fn misplaced_keys_name_the_place_they_belong() {
        assert_eq!(misplaced_key("build.defines"), Some("defines"));
        assert_eq!(misplaced_key("build.scope"), Some("scope"));
        assert_eq!(misplaced_key("build.installCommand"), Some("install.installCommand"));
        assert_eq!(misplaced_key("install.entrySource"), Some("build.entrySource"));
        // Correctly placed keys are never reported against themselves, and
        // nothing outside the known set is a misplacement.
        assert_eq!(misplaced_key("defines"), None);
        assert_eq!(misplaced_key("build.entrySource"), None);
        assert_eq!(misplaced_key("bananas"), None);
        assert_eq!(misplaced_key("build.bananas"), None);
    }

    /// Two engines own a `config:`. Guessing between them would send the author
    /// after the wrong one-line fix, so warn instead.
    #[test]
    fn a_leaf_two_known_keys_share_is_ambiguous() {
        assert_eq!(misplaced_key("config"), None);
        // …unless what was written points at one of them.
        assert_eq!(misplaced_key("tailwind.config"), Some("tailwind.build.config"));
        assert_eq!(misplaced_key("unocss.config"), Some("unocss.build.config"));
    }

    /// `serde_ignored` reports leaves, so the ignored key is a PREFIX of the
    /// path we are handed. Getting this wrong makes the whole check dead for
    /// every block-shaped key — which is all of the ones worth catching.
    #[test]
    fn ignored_paths_are_read_back_to_the_key_that_was_ignored() {
        assert_eq!(
            ignored_key_prefixes("build.defines[0].key"),
            vec!["build.defines".to_string(), "build".to_string()]
        );
        assert_eq!(
            first_misplaced_key(
                &serde_yaml::Value::Null,
                &["build.defines[0].key".to_string(), "build.defines[0].value".to_string()]
            ),
            Some(("build.defines".to_string(), "defines"))
        );
    }

    /// The server's keys are none of our business here either — a
    /// `components[0].source` must not read as a misplaced top-level
    /// `source:`.
    #[test]
    fn server_owned_keys_are_never_misplaced() {
        let none = serde_yaml::Value::Null;
        assert_eq!(first_misplaced_key(&none, &["components[0].source".to_string()]), None);
        assert_eq!(first_misplaced_key(&none, &["providers[0].name".to_string()]), None);
    }

    /// The 21 hand-written manifests behind the Vue sweep, as they stand
    /// today: not one of them may newly fail. A check that fires on a correct
    /// manifest costs more than the bug it catches.
    #[test]
    fn real_manifests_have_no_misplaced_keys() {
        let corpus = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/manifest_corpus");
        let Ok(entries) = std::fs::read_dir(&corpus) else {
            return; // fixtures not vendored in this checkout
        };
        let mut checked = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                continue;
            }
            let yaml = std::fs::read_to_string(&path).unwrap();
            let mut ignored: Vec<String> = Vec::new();
            let de = serde_yaml::Deserializer::from_str(&yaml);
            let _: ManifestRaw =
                serde_ignored::deserialize(de, |p| ignored.push(normalise_ignored_path(&p.to_string())))
                    .unwrap();
            let doc: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
            assert_eq!(
                first_misplaced_key(&doc, &ignored),
                None,
                "{} reports a misplaced key",
                path.display()
            );
            checked += 1;
        }
        assert!(checked >= 20, "expected the sweep corpus, got {checked} manifests");
    }

    /// The same corpus against the `additionalModules` warning (issue #280).
    ///
    /// It passes with zero hits today, and that is the point: a warning that
    /// fires on a correct manifest is worse than none, and this is the row
    /// that catches it if the presence check is ever loosened.
    #[test]
    fn real_manifests_do_not_trip_the_additional_modules_warning() {
        let corpus = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/manifest_corpus");
        let Ok(entries) = std::fs::read_dir(&corpus) else {
            return; // fixtures not vendored in this checkout
        };
        let mut checked = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                continue;
            }
            let yaml = std::fs::read_to_string(&path).unwrap();
            let parsed: ManifestRaw = serde_yaml::from_str(&yaml).unwrap();
            assert!(
                additional_modules_warning(parsed.additional_modules.as_ref()).is_none(),
                "{} trips the additionalModules warning",
                path.display()
            );
            checked += 1;
        }
        assert!(checked >= 20, "expected the sweep corpus, got {checked} manifests");
    }

    /// The same 21 manifests against the default-export check (issue #260):
    /// not one of them may newly fail. Deserialised rather than `load_manifest`ed
    /// for the same reason as the test above — the repos they describe aren't
    /// checked out here, so no path in them resolves.
    #[test]
    fn real_manifests_all_default_export_what_the_barrel_reads() {
        let corpus = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/manifest_corpus");
        let Ok(entries) = std::fs::read_dir(&corpus) else {
            return; // fixtures not vendored in this checkout
        };
        let mut checked = 0;
        let mut with_inline_source = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                continue;
            }
            let yaml = std::fs::read_to_string(&path).unwrap();
            let raw: ManifestRaw = serde_yaml::from_str(&yaml).unwrap();
            let Some(build) = raw.build else { continue };
            let language = build
                .frame_language
                .as_deref()
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .unwrap_or_else(|| if build.framework == "react" { "tsx".into() } else { "vue".into() });
            let frame_source = if language == "vue" { None } else { build.frame_source.as_deref() };
            for (key, source) in [
                ("frameInstallSource", build.frame_install_source.as_deref()),
                ("frameSource", frame_source),
                ("pluginsSource", build.plugins_source.as_deref()),
            ] {
                let Some(source) = source else { continue };
                with_inline_source += 1;
                assert!(
                    crate::live_source::export_shape::has_default_export(source),
                    "{}: {key} would now be refused",
                    path.display()
                );
            }
            checked += 1;
        }
        assert!(checked >= 20, "expected the sweep corpus, got {checked} manifests");
        // The check has to actually see something, or it passes vacuously.
        assert!(with_inline_source >= 10, "only {with_inline_source} inline sources exercised");
    }

    /// `build:` is an `Option<BuildRaw>`, so every path under it arrives with
    /// a `?` segment for the `Some` layer. Left in, the check below never
    /// matches and the warning quotes a path no author ever wrote.
    #[test]
    fn option_segments_are_stripped_from_ignored_paths() {
        assert_eq!(normalise_ignored_path("build.?.defines"), "build.defines");
        assert_eq!(normalise_ignored_path("tailwindMode"), "tailwindMode");
    }

    /// A duplicate is not a lost setting. Every manifest in the sweep carries
    /// a top-level `framework:` next to the `build.framework:` the build
    /// reads; the bundle is correct either way, so this warns like any other
    /// unread key and must not fail the build.
    #[test]
    fn a_key_that_is_also_correctly_placed_does_not_fail() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("entry.ts"), "export const a = 1;\n").unwrap();
        let manifest = dir.path().join("statecraft.yaml");
        std::fs::write(
            &manifest,
            "name: T\nslug: t\nframework: vue\nsource:\n  live: true\nbuild:\n  framework: vue\n  entry: entry.ts\n",
        )
        .unwrap();
        let m = load_manifest(&manifest).expect("a redundant key must not fail the load");
        let codes: Vec<&str> = m.warnings.iter().map(|w| w.code.as_str()).collect();
        assert_eq!(codes, vec!["unknown_manifest_key"]);
        assert!(m.warnings[0].message.contains("build.framework"), "{}", m.warnings[0].message);
    }

    /// End to end: the manifest from issue #258 must not load at all.
    fn write_repo_manifest(repo: &str) -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("entry.ts"), "export const a = 1;\n").unwrap();
        let manifest = dir.path().join("statecraft.yaml");
        std::fs::write(
            &manifest,
            format!("name: T\nslug: t\nsource:\n  live: true\n{repo}build:\n  framework: react\n  entry: entry.ts\n"),
        )
        .unwrap();
        (dir, manifest)
    }

    #[test]
    fn bundlers_without_their_own_config_lookup_need_a_bundler_config() {
        let (dir, path) = write_repo_manifest("");
        let base = std::fs::read_to_string(&path).unwrap();
        std::fs::write(dir.path().join("webpack.config.js"), "module.exports = {}\n").unwrap();
        std::fs::write(&path, format!("{base}  bundler: rspack\n")).unwrap();
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::BundlerConfigRequired { .. }), "{err}");
        std::fs::write(&path, format!("{base}  bundler: webpack\n  bundlerConfig: webpack.config.js\n")).unwrap();
        let m = load_manifest(&path).unwrap();
        let native = m.build.native.unwrap();
        assert_eq!(native.bundler, crate::importer::native_build::BundlerChoice::Webpack);
        assert!(native.config_file.unwrap().ends_with("webpack.config.js"));
        // Rsbuild finds its own config file, as Vite does.
        std::fs::write(&path, format!("{base}  bundler: rsbuild\n")).unwrap();
        let m = load_manifest(&path).unwrap();
        let native = m.build.native.unwrap();
        assert_eq!(native.bundler, crate::importer::native_build::BundlerChoice::Rsbuild);
        assert!(native.config_file.is_none());
        // Rollup, tsup and tsdown need their config named, and may say which entry of a list.
        for bundler in ["rollup", "tsup", "tsdown"] {
            std::fs::write(&path, format!("{base}  bundler: {bundler}\n")).unwrap();
            assert!(matches!(load_manifest(&path).unwrap_err(), ManifestError::BundlerConfigRequired { .. }));
        }
        std::fs::write(&path, format!("{base}  bundler: rollup\n  bundlerConfig: webpack.config.js\n  bundlerConfigIndex: 1\n")).unwrap();
        assert_eq!(
            load_manifest(&path).unwrap().build.native.unwrap().config_index,
            Some(crate::importer::native_build::ConfigSelect::Index(1))
        );
        std::fs::write(&path, format!("{base}  bundler: rollup\n  bundlerConfig: webpack.config.js\n  bundlerConfigIndex: renderer\n")).unwrap();
        assert_eq!(
            load_manifest(&path).unwrap().build.native.unwrap().config_index,
            Some(crate::importer::native_build::ConfigSelect::Key("renderer".into()))
        );
        std::fs::write(&path, format!("{base}  bundler: tsup\n  bundlerConfig: webpack.config.js\n")).unwrap();
        let native = load_manifest(&path).unwrap().build.native.unwrap();
        assert_eq!(native.bundler, crate::importer::native_build::BundlerChoice::Tsup);
        assert_eq!(native.config_index, None);
        assert!(native.bundler_args.is_empty());
        std::fs::write(&path, format!("{base}  bundler: tsup\n  bundlerConfig: webpack.config.js\n  bundlerArgs: [--env, target=lib]\n")).unwrap();
        let native = load_manifest(&path).unwrap().build.native.unwrap();
        assert_eq!(native.bundler_args, vec!["--env".to_string(), "target=lib".to_string()]);
    }

    #[test]
    fn load_manifest_reads_the_dev_server_memory_limit() {
        let (_dir, path) = write_repo_manifest("");
        let base = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, format!("{base}  bundler: vite\n  devServerMemoryMb: 4096\n")).unwrap();
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.build.native.as_ref().and_then(|n| n.dev_server_memory_mb), Some(4096));
        assert!(!strip_ci_only_blocks(&m.yaml).contains("devServerMemoryMb"));

        std::fs::write(&path, format!("{base}  bundler: vite\n")).unwrap();
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.build.native.as_ref().and_then(|n| n.dev_server_memory_mb), None);

        std::fs::write(&path, format!("{base}  bundler: vite\n  devServerMemoryMb: 100\n")).unwrap();
        let err = load_manifest(&path).expect_err("too small");
        assert!(matches!(err, ManifestError::BadDevServerMemory { got: 100, .. }), "{err}");
    }

    #[test]
    fn load_manifest_reads_the_repo_block() {
        let (_dir, path) = write_repo_manifest("repo:\n  url: https://github.com/acme/ui\n  branch: main\n  path: /packages/ui/\n");
        let m = load_manifest(&path).unwrap();
        let repo = m.repo.clone().expect("repo block");
        assert_eq!(repo.url, "https://github.com/acme/ui");
        assert_eq!(repo.branch.as_deref(), Some("main"));
        assert_eq!(repo.path.as_deref(), Some("packages/ui"));
        assert_eq!(m.path_in_repo().as_deref(), Some("packages/ui/statecraft.yaml"));
        assert!(!strip_ci_only_blocks(&m.yaml).contains("repo:"));
        assert!(m.warnings.is_empty(), "{:?}", m.warnings);
    }

    #[test]
    fn load_manifest_without_a_repo_block_has_none() {
        let (_dir, path) = write_repo_manifest("");
        let m = load_manifest(&path).unwrap();
        assert!(m.repo.is_none());
        assert!(m.path_in_repo().is_none());
    }

    #[test]
    fn load_manifest_rejects_a_repo_url_that_is_not_a_full_repository_address() {
        for bad in [
            "acme/ui",
            "github.com/acme/ui",
            "https://github.com",
            "https://github.com/",
            "ftp://github.com/acme/ui",
            "https://user:secret@github.com/acme/ui",
            "http://169.254.169.254/acme/ui",
        ] {
            let (_dir, path) = write_repo_manifest(&format!("repo:\n  url: {bad}\n"));
            let err = load_manifest(&path).expect_err(bad);
            assert!(matches!(err, ManifestError::BadRepoUrl { .. }), "{bad}: {err}");
        }
    }

    #[test]
    fn load_manifest_accepts_http_ssh_and_private_repo_urls() {
        for good in [
            "http://git.corp:8080/acme/ui.git",
            "http://192.168.1.20:3000/acme/ui",
            "git@github.com:acme/ui.git",
            "ssh://git@git.corp:2222/acme/design/ui.git",
        ] {
            let (_dir, path) = write_repo_manifest(&format!("repo:\n  url: \"{good}\"\n"));
            let repo = load_manifest(&path).expect(good).repo.expect(good);
            assert_eq!(repo.url, good);
        }
    }

    #[test]
    fn load_manifest_rejects_defines_nested_under_build() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("entry.ts"), "export const a = 1;\n").unwrap();
        let manifest = dir.path().join("statecraft.yaml");
        std::fs::write(
            &manifest,
            "name: T\nslug: t\nsource:\n  live: true\nbuild:\n  framework: vue\n  entry: entry.ts\n  defines:\n    - key: __APP_INFO__\n      value: '{}'\n",
        )
        .unwrap();
        let err = load_manifest(&manifest).expect_err("misplaced `defines:` must fail the load");
        let ManifestError::MisplacedKey { found, expected, .. } = &err else {
            panic!("expected MisplacedKey, got {err}");
        };
        assert_eq!(found, "build.defines");
        assert_eq!(*expected, "defines");
        let rendered = err.to_string();
        assert!(rendered.contains("a top-level key"), "{rendered}");
        assert!(rendered.contains("`build:` key"), "{rendered}");
    }

    /// End to end through `load_manifest`, because the wiring is the part that
    /// can silently regress: `serde_ignored` has to actually be in the path.
    /// A manifest that parses fine and carries a flat `tailwindMode:` must
    /// come back with the warning attached.
    #[test]
    fn load_manifest_reports_a_flattened_tailwind_key() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("entry.ts"), "export const a = 1;\n").unwrap();
        let manifest = dir.path().join("statecraft.yaml");
        std::fs::write(
            &manifest,
            "name: T\nslug: t\nsource:\n  live: true\nbuild:\n  framework: vue\n  entry: entry.ts\ntailwindMode: v4\n",
        )
        .unwrap();
        let m = load_manifest(&manifest).expect("manifest parses");
        // The key is still dropped, as before. That part is expected.
        assert!(m.tailwind_build.is_none());
        // What changed is that we now say so.
        let codes: Vec<&str> = m.warnings.iter().map(|w| w.code.as_str()).collect();
        assert_eq!(codes, vec!["unknown_manifest_key"]);
        assert!(m.warnings[0].message.contains("tailwind.build.mode"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_manifest(dir: &Path, body: &str) -> PathBuf {
        let path = dir.join("statecraft.yaml");
        std::fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn loads_minimal_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.build.framework.as_str(), "react");
        assert!(m.build.entry_abs.ends_with("entry.tsx"));
        assert!(m.build.frame_abs.is_none());
        assert!(m.scope.is_empty());
    }

    #[test]
    fn parses_slug_and_trims_it() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "slug: demo-northwind-pay  \nsource:\n  live: true\n\
             build:\n  entry: ./entry.tsx\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.slug.as_deref(), Some("demo-northwind-pay"));
    }

    #[test]
    fn slug_is_none_when_absent_or_blank() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let bare = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n",
        );
        assert!(load_manifest(&bare).unwrap().slug.is_none());

        // A blank `slug:` must not resolve to an empty-string slug —
        // `publish` would take it as "resolved" and then look up a row
        // named "" instead of telling the user to pass `--slug`.
        let blank = write_manifest(
            tmp.path(),
            "slug: \"\"\nsource:\n  live: true\n\
             build:\n  entry: ./entry.tsx\n  framework: react\n",
        );
        assert!(load_manifest(&blank).unwrap().slug.is_none());
    }

    #[test]
    fn read_slug_gives_the_declared_slug_only() {
        let tmp = tempfile::tempdir().unwrap();
        // The entry file does not exist yet, which `load_manifest` refuses.
        let declared = write_manifest(
            tmp.path(),
            "slug: vben-shadcn-ui \nsource:\n  live: true\nbuild:\n  entry: ./dist/index.js\n  framework: vue\n",
        );
        assert_eq!(read_slug(&declared).unwrap().as_deref(), Some("vben-shadcn-ui"));

        let bare = write_manifest(tmp.path(), "name: Acme\nsource:\n  live: true\n");
        assert_eq!(read_slug(&bare).unwrap(), None);
        let blank = write_manifest(tmp.path(), "slug: \"  \"\n");
        assert_eq!(read_slug(&blank).unwrap(), None);

        assert!(matches!(
            read_slug(&tmp.path().join("missing.yaml")),
            Err(ManifestError::NotFound(_))
        ));
        let broken = write_manifest(tmp.path(), "slug: [unclosed\n");
        assert!(matches!(read_slug(&broken), Err(ManifestError::Yaml { .. })));
    }

    #[test]
    fn parses_css_engine_imports_when_set() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n\
             cssEngine: stylex\ncssEngineImports:\n  - ./styles/reset.css\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.css_engine.as_deref(), Some("stylex"));
        assert_eq!(m.css_engine_imports, vec!["./styles/reset.css".to_string()]);
        assert!(!m.css_engine_imports_replace_defaults);
    }

    #[test]
    fn parses_unocss_build_block() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n\
             unocss:\n  build:\n    config: ./uno.config.ts\n    presets:\n      - uno\n      - icons\n",
        );
        let m = load_manifest(&path).unwrap();
        let uno = m.unocss_build.expect("unocss.build parsed");
        assert_eq!(uno.config.as_deref(), Some("./uno.config.ts"));
        assert_eq!(uno.presets, vec!["uno".to_string(), "icons".to_string()]);
    }

    #[test]
    /// Issue #249: several shared SCSS modules + a load path, the shape a real
    /// app's vite config has. Order is preserved and every entry must exist.
    fn parses_scss_shared_list_and_load_paths() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        std::fs::create_dir_all(tmp.path().join("src/styles/abstracts")).unwrap();
        for f in ["_functions.scss", "_mixins.scss", "_breakpoints.scss"] {
            std::fs::write(tmp.path().join("src/styles/abstracts").join(f), "").unwrap();
        }
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: react\n\
             scssShared:\n\
             \x20 - ./src/styles/abstracts/_functions.scss\n\
             \x20 - ./src/styles/abstracts/_mixins.scss\n\
             \x20 - ./src/styles/abstracts/_breakpoints.scss\n\
             scssLoadPaths:\n  - ./src/styles\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(
            m.scss_shared,
            vec![
                "./src/styles/abstracts/_functions.scss",
                "./src/styles/abstracts/_mixins.scss",
                "./src/styles/abstracts/_breakpoints.scss",
            ]
        );
        assert_eq!(m.scss_load_paths, vec!["./src/styles"]);

        // A typo in any entry is still an error, named individually.
        let bad = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: react\n\
             scssShared:\n\
             \x20 - ./src/styles/abstracts/_functions.scss\n\
             \x20 - ./src/styles/abstracts/_nope.scss\n",
        );
        let err = load_manifest(&bad).unwrap_err();
        assert!(
            matches!(&err, ManifestError::ScssSharedMissing { scss_shared, .. }
                if scss_shared.ends_with("_nope.scss")),
            "got {err}"
        );

        // A load path has to be a directory — pointing it at a file is the
        // easiest way to get this wrong and the failure downstream (Sass just
        // doesn't find anything) is silent.
        std::fs::write(tmp.path().join("src/styles/x.scss"), "").unwrap();
        let bad_dir = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: react\n\
             scssLoadPaths:\n  - ./src/styles/x.scss\n",
        );
        assert!(matches!(
            load_manifest(&bad_dir).unwrap_err(),
            ManifestError::ScssLoadPathMissing { .. }
        ));
    }




    #[test]
    fn parses_install_aliases_scss_defines() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        std::fs::create_dir_all(tmp.path().join("src")).unwrap();
        std::fs::write(tmp.path().join("src/_shared.scss"), "$x: 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n\
             install:\n  installCwd: .\n  packageManager: pnpm\n  runInstallScripts: true\n\
             aliases:\n  - name: \"@\"\n    path: ./src\n\
             resolveConditions:\n  - code\n  - source\n\
             scssShared: ./src/_shared.scss\n\
             defines:\n  - key: BUILD_CONFIG\n    value: \"{}\"\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.install.package_manager.as_deref(), Some("pnpm"));
        assert!(m.install.run_install_scripts);
        // `.` collapses to None (= install at manifest dir).
        assert!(m.install.install_cwd.is_none());
        assert_eq!(m.aliases.len(), 1);
        assert_eq!(m.aliases[0].name, "@");
        assert!(matches!(&m.aliases[0].target, crate::importer::bundler::AliasTarget::Path(p) if p == "./src"));
        assert_eq!(m.resolve_conditions, vec!["code", "source"]);
        // A scalar still parses — every manifest already on disk uses one.
        assert_eq!(m.scss_shared, vec!["./src/_shared.scss"]);
        assert_eq!(m.defines.len(), 1);
        assert_eq!(m.defines[0].key, "BUILD_CONFIG");
        assert_eq!(m.defines[0].value, "{}");
    }

    #[test]
    fn install_command_suppresses_pm_and_skip() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n\
             install:\n  installCommand: pnpm install --filter foo\n  packageManager: pnpm\n  skipInstall: true\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(
            m.install.install_command.as_deref(),
            Some("pnpm install --filter foo")
        );
        assert!(m.install.package_manager.is_none());
        assert!(!m.install.skip_install);
    }

    #[test]
    fn bad_package_manager_errors() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: react\ninstall:\n  packageManager: rush\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::BadPackageManager { .. }));
    }

    #[test]
    fn parses_and_validates_node_block() {
        use crate::node_manager::{NodeBlock, VersionManager};
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let base = "build:\n  entry: ./entry.tsx\n  framework: react\n";
        let path = write_manifest(tmp.path(), &format!("{base}node:\n  manager: fnm\n  version: 22.12.0\n"));
        let m = load_manifest(&path).unwrap();
        let want = NodeBlock { manager: Some(VersionManager::Fnm), version: "22.12.0".into() };
        assert_eq!(m.install.node.as_ref(), Some(&want));
        assert_eq!(m.bundle_inputs().install.node, Some(want));

        let path = write_manifest(tmp.path(), base);
        assert!(load_manifest(&path).unwrap().install.node.is_none());

        let path = write_manifest(tmp.path(), &format!("{base}node:\n  manager: asdf\n  version: 22.12.0\n"));
        assert!(matches!(load_manifest(&path).unwrap_err(), ManifestError::BadNodeManager { .. }));

        for bad in ["\"22\"", "\"22.12\"", "\">=22\"", "v22.12.0"] {
            let path = write_manifest(tmp.path(), &format!("{base}node:\n  manager: nvm\n  version: {bad}\n"));
            assert!(
                matches!(load_manifest(&path).unwrap_err(), ManifestError::BadNodeVersion { .. }),
                "{bad}"
            );
        }

        let path = write_manifest(tmp.path(), &format!("{base}node:\n  manager: volta\n"));
        assert!(matches!(load_manifest(&path).unwrap_err(), ManifestError::IncompleteNode { .. }));

        // No manager: build with the Node on PATH and check its version.
        for (written, want) in [("22.12.0", "22.12.0"), ("\"22\"", "22"), ("\"22.12\"", "22.12"), ("'22.10'", "22.10")] {
            let path = write_manifest(tmp.path(), &format!("{base}node:\n  version: {written}\n"));
            let m = load_manifest(&path).unwrap();
            assert_eq!(
                m.install.node,
                Some(NodeBlock { manager: None, version: want.into() }),
                "{written}"
            );
        }
        for bad in ["\">=22\"", "v22.12.0", "lts"] {
            let path = write_manifest(tmp.path(), &format!("{base}node:\n  version: {bad}\n"));
            assert!(
                matches!(load_manifest(&path).unwrap_err(), ManifestError::BadNodeVersion { .. }),
                "{bad}"
            );
        }

        // YAML reads an unquoted version as a number: `22.10` would become 22.1.
        for (manager, written) in [("", "22.10"), ("", "22"), ("  manager: fnm\n", "22.10")] {
            let path = write_manifest(tmp.path(), &format!("{base}node:\n{manager}  version: {written}\n"));
            let err = load_manifest(&path).unwrap_err();
            assert!(matches!(err, ManifestError::NodeVersionNotQuoted { .. }), "{written}: {err}");
            assert!(err.to_string().contains("must be in quotes"), "{err}");
        }
    }

    #[test]
    fn parses_vue_version() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nvueVersion: 3.5.13\nbuild:\n  entry: ./entry.ts\n  framework: vue\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.vue_version.as_deref(), Some("3.5.13"));
        // Flows into the bundle inputs the daemon + CI publish both consume.
        assert_eq!(m.bundle_inputs().vue_version.as_deref(), Some("3.5.13"));
    }

    /// Issue #276. `peers:` reaches the build (specifier → externals) as well
    /// as the row (url → frame importmap). Before this it was in
    /// `SERVER_OWNED_KEYS` and the build never saw it, so Vite inlined a
    /// private copy and the importmap entry resolved nothing.
    #[test]
    fn parses_peers() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             peers:\n  - specifier: styled-components\n    url: https://esm.sh/styled-components@6.4.4?external=react,react-dom\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.peers.len(), 1);
        assert_eq!(m.peers[0].specifier, "styled-components");
        assert!(m.peers[0].url.contains("styled-components@6.4.4"));
        // The half the build consumes.
        assert_eq!(
            m.bundle_inputs().user_peers,
            vec!["styled-components".to_string()]
        );
    }

    #[test]
    fn peers_absent_is_empty() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: react\n",
        );
        assert!(load_manifest(&path).unwrap().peers.is_empty());
    }

    /// The server's Zod refuses this too, but only after a full install and
    /// build have been spent. Refusing at parse time costs microseconds.
    #[test]
    fn rejects_a_locked_peer_specifier() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             peers:\n  - specifier: react\n    url: https://esm.sh/react@19.0.0\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let err = load_manifest(&path).unwrap_err().to_string();
        assert!(err.contains("react"), "{err}");
        assert!(err.contains("locked"), "{err}");
    }

    /// `react/jsx-runtime` is an UNLOCKED peer row — it needs an
    /// `externalSpec` — but it resolves through the locked `react/` importmap
    /// prefix, so repointing it lands a second React. An exact-match check
    /// would let this through.
    #[test]
    fn rejects_a_locked_peer_subpath_prefix() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             peers:\n  - specifier: react/jsx-runtime\n    url: https://esm.sh/react@19.0.0/jsx-runtime\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let err = load_manifest(&path).unwrap_err().to_string();
        assert!(err.contains("react/jsx-runtime"), "{err}");
    }

    /// The canvas CSP allows scripts from esm.sh only, so any other host is
    /// fetched and refused at render time with nothing on this side saying so.
    #[test]
    fn rejects_a_non_esm_sh_peer_url() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             peers:\n  - specifier: styled-components\n    url: https://unpkg.com/styled-components@6.4.4\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let err = load_manifest(&path).unwrap_err().to_string();
        assert!(err.contains("esm.sh"), "{err}");
    }

    /// `peers` moved out of `SERVER_OWNED_KEYS` when the build started reading
    /// it. If the field were ever dropped from `ManifestRaw`, `serde_ignored`
    /// would report it and — no longer being server-owned — it would warn on
    /// every build of a correct manifest.
    #[test]
    fn peers_is_not_reported_as_an_unknown_key() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             peers:\n  - specifier: styled-components\n    url: https://esm.sh/styled-components@6.4.4\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(
            !m.warnings.iter().any(|w| w.message.contains("peers")),
            "{:?}",
            m.warnings
        );
    }

    #[test]
    fn additional_modules_on_a_live_manifest_warns_and_does_not_refuse() {
        // Issue #280. The bundle now carries the repo's own styling runtime
        // while an `additionalModules` companion still resolves the canvas's,
        // so the two stop sharing an instance. Warn, never refuse: nothing on
        // disk uses this combination.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             additionalModules:\n  - npm: \"@radix-ui/react-icons\"\n    version: 1.3.2\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let m = load_manifest(&path).expect("must not refuse");
        assert!(
            m.warnings
                .iter()
                .any(|w| w.code == "additional_modules_not_shared"),
            "{:?}",
            m.warnings
        );
    }

    #[test]
    fn additional_modules_is_not_reported_as_an_unknown_key() {
        // It stays in SERVER_OWNED_KEYS, and now also has a field, so it must
        // not be reported twice or reported as a typo.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             additionalModules:\n  - npm: \"@radix-ui/react-icons\"\n    version: 1.3.2\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(
            !m.warnings
                .iter()
                .any(|w| w.code == "unknown_manifest_key"),
            "{:?}",
            m.warnings
        );
    }

    #[test]
    fn install_verify_command_is_not_reported_as_an_unknown_key() {
        // A handoff reads `install.verifyCommand`. The build does not run it,
        // but it must not be reported as a typo either.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.ts\n  framework: react\n\
             install:\n  verifyCommand: pnpm run typecheck\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(
            !m.warnings.iter().any(|w| w.code == "unknown_manifest_key"),
            "{:?}",
            m.warnings
        );
    }

    #[test]
    fn a_manifest_without_additional_modules_does_not_warn() {
        // The negative. A warning that fires the same before and after the
        // condition it names is worse than none.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(
            !m.warnings
                .iter()
                .any(|w| w.code == "additional_modules_not_shared"),
            "{:?}",
            m.warnings
        );
    }

    #[test]
    fn an_empty_additional_modules_list_does_not_warn() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nadditionalModules: []\n\
             build:\n  entry: ./entry.ts\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(
            !m.warnings
                .iter()
                .any(|w| w.code == "additional_modules_not_shared"),
            "{:?}",
            m.warnings
        );
    }

    #[test]
    fn vue_shared_is_refused_as_a_peer_specifier() {
        // Locked since issue #280 — `buildVueImportmapJson` already passed it
        // as `alsoLocked`, so it never won in a real frame. Refused here so an
        // author learns before an install is spent, not after a blank frame.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\n\
             peers:\n  - specifier: \"@vue/shared\"\n    url: https://esm.sh/@vue/shared@3.5.13\n\
             build:\n  entry: ./entry.ts\n  framework: vue\n",
        );
        assert!(load_manifest(&path).is_err());
    }

    #[test]
    fn vue_version_absent_is_none() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n",
        );
        assert!(load_manifest(&path).unwrap().vue_version.is_none());
    }

    #[test]
    fn bad_vue_version_errors() {
        // A version with characters outside the semver charset is rejected at
        // load — it would otherwise be interpolated raw into the scratch
        // package.json version field (#177).
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nvueVersion: \"3.5.13 || latest\"\nbuild:\n  entry: ./entry.ts\n  framework: vue\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::BadVueVersion { .. }));
    }

    #[test]
    fn alias_path_missing_errors() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: react\naliases:\n  - name: \"@\"\n    path: ./nope\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::AliasPathMissing { .. }));
    }

    #[test]
    fn define_values_are_validated_at_parse_time() {
        // esbuild embeds a define value verbatim and rejects anything that
        // isn't a JSON literal or an entity name — several minutes into the
        // build, naming a file in node_modules rather than the manifest. The
        // classic slip is a bare version string, which a real import burned a
        // build attempt on despite the agent docs warning about it in prose.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let bad = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.ts\n  framework: vue\n\
             defines:\n  - key: __APP_VERSION__\n    value: 0.0.0\n",
        );
        let err = load_manifest(&bad).unwrap_err();
        assert!(matches!(err, ManifestError::BadDefineValue { .. }), "{err}");
        // ...and the message shows the fix, not just the fault.
        // The message must show the FIX, not just name the fault.
        assert!(err.to_string().contains("'\"0.0.0\"'"), "{err}");

        // Everything esbuild actually accepts still parses.
        // Quoted in YAML where the bare form would parse as a map/number
        // rather than a string — that's the fixture's problem, not esbuild's.
        for v in ["'\"0.0.0\"'", "false", "0", "'{}'", "null", "globalThis.foo"] {
            let ok = write_manifest(
                tmp.path(),
                &format!(
                    "build:\n  entry: ./entry.ts\n  framework: vue\n\
                     defines:\n  - key: __X__\n    value: {v}\n"
                ),
            );
            assert!(load_manifest(&ok).is_ok(), "should accept define value {v}");
        }
    }

    #[test]
    fn alias_source_parses_and_skips_the_existence_check() {
        // Inline source has nothing on disk to check, because it lives in the
        // manifest rather than in the user's working tree.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.ts\n  framework: vue\n\
             aliases:\n  - name: \"#imports\"\n    source: |\n      export * from 'vue';\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.aliases.len(), 1);
        assert!(matches!(
            &m.aliases[0].target,
            crate::importer::bundler::AliasTarget::Source(src) if src.contains("from 'vue'")
        ));
        // Build-only, so it never reaches the editor's row.
        assert!(!strip_ci_only_blocks(&m.yaml).contains("#imports"));
    }

    #[test]
    fn alias_needs_exactly_one_target() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let both = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.ts\n  framework: vue\n\
             aliases:\n  - name: \"@\"\n    path: ./entry.ts\n    source: |\n      export {};\n",
        );
        assert!(matches!(
            load_manifest(&both).unwrap_err(),
            ManifestError::AliasTargetConflict { .. }
        ));
        let neither = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.ts\n  framework: vue\naliases:\n  - name: \"@\"\n",
        );
        assert!(matches!(
            load_manifest(&neither).unwrap_err(),
            ManifestError::AliasTargetMissing { .. }
        ));
    }

    #[test]
    fn entry_source_replaces_a_path_entry() {
        // A repo with no component barrel of its own (@nuxt/ui ships only
        // individual .vue files) can still be described entirely by its
        // manifest, instead of generating a barrel into the working tree.
        let tmp = tempfile::tempdir().unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  framework: vue\n  entrySource: |\n    export { default as UButton } from '@nuxt/ui/runtime/components/Button.vue';\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(m.build.entry_source.as_deref().unwrap().contains("UButton"));
        assert!(m.bundle_inputs().entry_source.is_some());
    }

    #[test]
    fn entry_needs_exactly_one_target() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let both = write_manifest(
            tmp.path(),
            "build:\n  framework: vue\n  entry: ./entry.ts\n  entrySource: |\n    export {};\n",
        );
        assert!(matches!(
            load_manifest(&both).unwrap_err(),
            ManifestError::EntryConflict { .. }
        ));
        let neither = write_manifest(tmp.path(), "build:\n  framework: vue\n");
        assert!(matches!(
            load_manifest(&neither).unwrap_err(),
            ManifestError::EntryTargetMissing { .. }
        ));
    }

    #[test]
    fn alias_may_point_at_a_workspace_build_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        // `#imports` is generated by the build command, so it does not
        // exist yet. Parse-time rejection here killed the whole Nuxt
        // shape, whose shims are generated exactly this way.
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: vue\n\
             install:\n  workspaceBuildCommand: pnpm exec nuxt prepare\n\
             aliases:\n  - name: \"#imports\"\n    path: ./app/utils/index.ts\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.aliases.len(), 1);
        assert!(matches!(&m.aliases[0].target, crate::importer::bundler::AliasTarget::Path(p) if p == "./app/utils/index.ts"));
    }

    #[test]
    fn install_aliases_absent_yield_defaults() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(m.install.install_cwd.is_none());
        assert!(m.install.package_manager.is_none());
        assert!(!m.install.skip_install);
        assert!(m.aliases.is_empty());
        assert!(m.resolve_conditions.is_empty());
        assert!(m.scss_shared.is_empty());
        assert!(m.defines.is_empty());
    }

    #[test]
    fn render_manifest_yaml_round_trips_through_load() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("src")).unwrap();
        std::fs::write(tmp.path().join("src/index.tsx"), "export const x = 1;").unwrap();
        std::fs::write(tmp.path().join("src/globals.css"), "@tailwind base;").unwrap();
        std::fs::write(tmp.path().join("tailwind.config.ts"), "export default {};").unwrap();

        let install = ManifestInstall {
            package_manager: Some("pnpm".into()),
            run_install_scripts: true,
            ..Default::default()
        };
        let aliases = vec![ManifestAlias {
            name: "@".into(),
            target: crate::importer::bundler::AliasTarget::Path("./src".into()),
        }];
        let defines = vec![ManifestDefine {
            key: "BUILD_CONFIG".into(),
            value: "{}".into(),
        }];
        let resolve_conditions = vec!["code".to_string()];
        let globals = vec!["./src/globals.css".to_string()];
        let extra_packages: std::collections::BTreeMap<String, String> =
            [("unplugin-vue-components".to_string(), "^32.0.0".to_string())]
                .into_iter()
                .collect();
        let peers = vec![ManifestPeer {
            specifier: "styled-components".to_string(),
            url: "https://esm.sh/styled-components@6.4.4?external=react,react-dom".to_string(),
        }];
        let yaml = render_manifest_yaml(&ManifestRenderArgs {
            name: "Acme UI",
            slug: Some("acme-ui"),
            framework: "react",
            entry: "./src/index.tsx",
            bundler: None,
            bundler_config: None,
            frame: None,
            frame_source: Some(
                "import './src/globals.css';\nexport default ({ children }) => children;",
            ),
            frame_language: Some("tsx"),
            frame_install: None,
            plugins: None,
            plugins_source: None,
            extra_packages: &extra_packages,
            vue_version: None,
            peers: &peers,
            install: &install,
            aliases: &aliases,
            resolve_conditions: &resolve_conditions,
            scss_shared: &[],
            scss_load_paths: &[],
            defines: &defines,
            tailwind_mode: Some("v3"),
            tailwind_globals_css: &globals,
            tailwind_config: Some("./tailwind.config.ts"),
            tailwind_content: &[],
            css_engine: None,
            panda_config: None,
            css_engine_imports: &[],
            css_engine_imports_replace_defaults: false,
            unocss_config: None,
            unocss_globals_css: &[],
            unocss_presets: &[],
        });

        // Preamble carries the eject-detectable marker phrase.
        assert!(yaml.contains(IMPORT_SEED_PREAMBLE_MARKERS[0]));
        assert!(!yaml.contains("bundler"), "the built-in bundler writes no build.bundler");

        // Re-parse the emitted YAML cleanly.
        let path = write_manifest(tmp.path(), &yaml);
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.slug.as_deref(), Some("acme-ui"));
        assert_eq!(m.build.framework.as_str(), "react");
        assert!(m.build.entry_abs.ends_with("src/index.tsx"));
        assert!(m.build.frame_source.as_deref().unwrap().contains("globals.css"));
        assert_eq!(m.build.frame_language.as_deref(), Some("tsx"));
        assert_eq!(
            m.build.extra_packages.get("unplugin-vue-components").map(String::as_str),
            Some("^32.0.0"),
            "extraPackages must survive the render/parse round trip"
        );
        assert_eq!(
            m.peers,
            peers,
            "peers must survive the render/parse round trip — the renderer has to \
             emit every key load_manifest reads, or `live register` silently drops it"
        );
        assert_eq!(m.install.package_manager.as_deref(), Some("pnpm"));
        assert!(m.install.run_install_scripts);
        assert_eq!(m.aliases.len(), 1);
        assert_eq!(m.aliases[0].name, "@");
        assert_eq!(m.resolve_conditions, vec!["code"]);
        assert_eq!(m.defines.len(), 1);
        assert_eq!(m.defines[0].value, "{}");
        let tw = m.tailwind_build.expect("tailwind.build round-tripped");
        assert_eq!(tw.mode, "v3");
        assert_eq!(tw.globals_css.len(), 1);

        // The row YAML (post-strip) keeps editor fields, drops build/CI.
        let row = strip_ci_only_blocks(&yaml);
        assert!(row.contains("name:"));
        assert!(row.contains("scope:"));
        // `peers:` is a SHARED key: the build reads the specifier, the row
        // carries the url the frame importmap resolves against. Stripping it
        // would leave a bare import with nothing to resolve to.
        assert!(
            row.contains("peers:") && row.contains("styled-components@6.4.4"),
            "peers must survive strip_ci_only_blocks onto the row:\n{row}"
        );
        assert!(!row.contains("build:"));
        assert!(!row.contains("install:"));
        assert!(!row.contains("aliases:"));
        assert!(!row.contains("defines:"));
    }

    #[test]
    fn strip_ci_only_blocks_removes_aliases_scss_defines() {
        let yaml = "source:\n  live: true\naliases:\n  - name: \"@\"\n    path: ./src\nscssShared: ./src/_shared.scss\ndefines:\n  - key: FOO\n    value: \"1\"\nscope:\n  - Button\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("aliases:"));
        assert!(!stripped.contains("scssShared:"));
        assert!(!stripped.contains("defines:"));
        assert!(stripped.contains("scope:"));
        assert!(stripped.contains("- Button"));
    }


    #[test]
    fn rejects_flat_css_engine_unocss_with_dedicated_block_hint() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n\
             cssEngine: unocss\n",
        );
        let err = load_manifest(&path).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("unocss") && msg.contains("dedicated"),
            "expected error to point at the dedicated unocss: block, got: {msg}"
        );
    }

    #[test]
    fn parses_tailwind_build_block() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        std::fs::write(tmp.path().join("globals.css"), "@tailwind base;").unwrap();
        std::fs::write(tmp.path().join("tailwind.config.ts"), "export default {};").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\ntailwind:\n  build:\n    mode: v3\n    globalsCss:\n      - ./globals.css\n    config: ./tailwind.config.ts\n",
        );
        let m = load_manifest(&path).unwrap();
        let tw = m.tailwind_build.expect("tailwind.build block parsed");
        assert_eq!(tw.mode, "v3");
        assert_eq!(tw.globals_css.len(), 1);
        assert!(tw.globals_css[0].ends_with("globals.css"));
        assert!(tw.config.unwrap().ends_with("tailwind.config.ts"));
    }

    #[test]
    fn tailwind_absent_yields_none() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(m.tailwind_build.is_none());
    }

    #[test]
    fn tailwind_build_content_resolves_relative_globs_to_absolute() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        std::fs::write(tmp.path().join("globals.css"), "@tailwind base;").unwrap();
        std::fs::write(tmp.path().join("tailwind.config.ts"), "export default {};").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\ntailwind:\n  build:\n    mode: v3\n    globalsCss:\n      - ./globals.css\n    config: ./tailwind.config.ts\n    content:\n      - packages/ui/src/**/*.tsx\n      - /absolute/path/**/*.tsx\n",
        );
        let m = load_manifest(&path).unwrap();
        let tw = m.tailwind_build.expect("tailwind.build parsed");
        assert_eq!(tw.content.len(), 2);
        // Relative pattern joined with manifest dir → absolute
        assert!(tw.content[0].contains("packages/ui/src/**/*.tsx"));
        assert!(tw.content[0].starts_with('/'));
        // Absolute pattern passed through unchanged
        assert_eq!(tw.content[1], "/absolute/path/**/*.tsx");
    }

    #[test]
    fn tailwind_render_alongside_build_is_tolerated() {
        // `tailwind.render:` is the editor's concern; the CI parser
        // must accept its presence (no schema error) and leave it for
        // the strip pass to keep on its way to the row.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        std::fs::write(tmp.path().join("globals.css"), "@tailwind base;").unwrap();
        std::fs::write(tmp.path().join("tailwind.config.ts"), "export default {};").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\ntailwind:\n  build:\n    mode: v3\n    globalsCss:\n      - ./globals.css\n    config: ./tailwind.config.ts\n  render:\n    enabled: true\n    config:\n      theme:\n        extend: {}\n",
        );
        let m = load_manifest(&path).unwrap();
        let tw = m.tailwind_build.expect("tailwind.build parsed");
        assert_eq!(tw.mode, "v3");
    }

    #[test]
    fn tailwind_content_absent_yields_empty_vec() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        std::fs::write(tmp.path().join("globals.css"), "@tailwind base;").unwrap();
        std::fs::write(tmp.path().join("tailwind.config.ts"), "export default {};").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\ntailwind:\n  build:\n    mode: v3\n    globalsCss:\n      - ./globals.css\n    config: ./tailwind.config.ts\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(m.tailwind_build.unwrap().content.is_empty());
    }

    #[test]
    fn tailwind_globals_missing_errors() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\ntailwind:\n  build:\n    mode: v3\n    globalsCss:\n      - ./nonexistent.css\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::TailwindGlobalsMissing { .. }));
    }

    #[test]
    fn parses_scope_block() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: vue\nscope:\n  - Button\n  - Card\n",
        );
        let m = load_manifest(&path).unwrap();
        assert_eq!(m.build.framework.as_str(), "vue");
        assert_eq!(m.scope, vec!["Button", "Card"]);
    }

    #[test]
    fn extra_packages_parse_and_reject_malformed_entries() {
        let mk = |body: &str| {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(tmp.path().join("src")).unwrap();
            std::fs::write(tmp.path().join("src/index.ts"), "export const A = 1;").unwrap();
            let path = write_manifest(
                tmp.path(),
                &format!(
                    "source:\n  live: true\nbuild:\n  entry: ./src/index.ts\n  framework: vue\n{body}"
                ),
            );
            (tmp, load_manifest(&path))
        };

        let (_t, ok) = mk("  extraPackages:\n    unplugin-vue-components: \"^32.0.0\"\n    vue-i18n: \"^11.0.0\"\n");
        let m = ok.expect("valid extraPackages should parse");
        assert_eq!(m.build.extra_packages.len(), 2);
        assert_eq!(
            m.build.extra_packages.get("vue-i18n").map(String::as_str),
            Some("^11.0.0")
        );

        // An empty range lands verbatim in the scratch package.json, where it
        // surfaces as an install failure with no line number.
        let (_t2, bad) = mk("  extraPackages:\n    unplugin-icons: \"\"\n");
        assert!(
            matches!(bad, Err(ManifestError::BadExtraPackage { .. })),
            "an empty version range must be rejected at parse time"
        );

        // Absent is the common case and must stay empty, not error.
        let (_t3, none) = mk("");
        assert!(none.unwrap().build.extra_packages.is_empty());
    }

    #[test]
    fn rejects_the_kind_live_spelling_of_the_source_block() {
        // The wire form is the flag `live: true`. `kind: live` is what the
        // editor normalises TO, is what every doc calls these systems, and
        // is not a form the server's schema accepts — so it used to pass
        // `--dry-run` and fail a publish after a full install and build.
        let tmp = tempfile::tempdir().unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  kind: live\nbuild:\n  entry: ./src/index.ts\n  framework: vue\n",
        );
        std::fs::create_dir_all(tmp.path().join("src")).unwrap();
        std::fs::write(tmp.path().join("src/index.ts"), "export const A = 1;").unwrap();
        let err = load_manifest(&path).unwrap_err();
        let msg = err.to_string();
        assert!(matches!(err, ManifestError::BadSource { .. }), "{msg}");
        assert!(msg.contains("live: true"), "{msg}");
        assert!(msg.contains("kind: live"), "{msg}");
    }

    #[test]
    fn accepts_every_source_form_the_server_schema_does() {
        for form in ["live: true", "none: true", "css: true", "host: shadcn", "npm: \"@acme/ui\""] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(tmp.path().join("src")).unwrap();
            std::fs::write(tmp.path().join("src/index.ts"), "export const A = 1;").unwrap();
            let path = write_manifest(
                tmp.path(),
                &format!(
                    "source:\n  {form}\nbuild:\n  entry: ./src/index.ts\n  framework: vue\n"
                ),
            );
            assert!(load_manifest(&path).is_ok(), "should accept `{form}`");
        }
    }

    #[test]
    fn rejects_a_source_block_naming_two_kinds_or_none() {
        for (form, why) in [
            ("live: true\n  none: true", "two kinds"),
            ("localOnly: true", "no kind"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(tmp.path().join("src")).unwrap();
            std::fs::write(tmp.path().join("src/index.ts"), "export const A = 1;").unwrap();
            let path = write_manifest(
                tmp.path(),
                &format!(
                    "source:\n  {form}\nbuild:\n  entry: ./src/index.ts\n  framework: vue\n"
                ),
            );
            assert!(
                matches!(load_manifest(&path), Err(ManifestError::BadSource { .. })),
                "should reject {why}"
            );
        }
    }

    #[test]
    fn errors_on_missing_build() {
        let tmp = tempfile::tempdir().unwrap();
        let path = write_manifest(tmp.path(), "source:\n  live: true\n");
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::MissingBuild { .. }));
    }

    #[test]
    fn errors_on_unknown_framework() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.tsx\n  framework: svelte\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::UnknownFramework { .. }));
    }

    #[test]
    fn errors_on_missing_entry_file() {
        let tmp = tempfile::tempdir().unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./nope.tsx\n  framework: react\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::EntryMissing { .. }));
    }

    /// Issue #249: a monorepo DS whose own build produces the entry. The
    /// artifact cannot exist at parse time, because `workspaceBuildCommand`
    /// creates it. Existence is re-checked in the bundler after that command
    /// runs.
    #[test]
    fn entry_may_be_a_build_artifact_when_a_workspace_build_command_is_set() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("packages/twenty-ui/src")).unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./packages/twenty-ui/dist/index.mjs\n  framework: react\n\
             install:\n  workspaceBuildCommand: \"npx nx build twenty-ui\"\n",
        );
        let m = load_manifest(&path).unwrap();
        // Absolute, and rooted at the deepest directory that DOES exist.
        assert!(m.build.entry_abs.is_absolute());
        assert!(m
            .build
            .entry_abs
            .ends_with("packages/twenty-ui/dist/index.mjs"));
        assert!(m
            .build
            .entry_abs
            .starts_with(tmp.path().canonicalize().unwrap()));
    }

    /// The deferral is not a licence to skip validation: a directory-shaped or
    /// empty entry is still wrong at parse time, and without the workspace build
    /// command a missing entry still hard-errors.
    #[test]
    fn deferred_entry_still_needs_file_shape() {
        let tmp = tempfile::tempdir().unwrap();
        let path = write_manifest(
            tmp.path(),
            "build:\n  entry: ./packages/ui/dist/\n  framework: react\n\
             install:\n  workspaceBuildCommand: \"pnpm -r build\"\n",
        );
        assert!(matches!(
            load_manifest(&path).unwrap_err(),
            ManifestError::EntryMissing { .. }
        ));

        let tmp2 = tempfile::tempdir().unwrap();
        let path2 = write_manifest(
            tmp2.path(),
            "build:\n  entry: ./dist/index.mjs\n  framework: react\n\
             install:\n  packageManager: pnpm\n",
        );
        assert!(matches!(
            load_manifest(&path2).unwrap_err(),
            ManifestError::EntryMissing { .. }
        ));
    }

    #[test]
    fn parses_inline_frame_source() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n  frameSource: |\n    import '../src/styles/globals.css';\n    export default ({ children }) => children;\n  frameLanguage: tsx\n",
        );
        let m = load_manifest(&path).unwrap();
        // Inline source carries through; no file is resolved.
        assert!(m.build.frame_abs.is_none());
        assert!(m
            .build
            .frame_source
            .as_deref()
            .unwrap()
            .contains("globals.css"));
        assert_eq!(m.build.frame_language.as_deref(), Some("tsx"));
    }

    #[test]
    fn errors_when_frame_and_frame_source_both_set() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.tsx"), "export const x = 1;").unwrap();
        std::fs::write(tmp.path().join("f.tsx"), "export default () => null;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.tsx\n  framework: react\n  frame: ./f.tsx\n  frameSource: |\n    export default ({ children }) => children;\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::FrameConflict { .. }));
    }

    #[test]
    fn install_registry_survives_install_command() {
        // `installCommand` suppresses `packageManager` and `skipInstall`
        // because a custom command has taken those decisions over. It must NOT
        // suppress `registry`: that is the trap issue #278 is about, where a
        // repo needing one scope redirect lost the whole install surface to
        // get it. The default entry is still deliverable as an env var.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("statecraft.yaml");
        std::fs::write(
            &path,
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: react\n\
             install:\n  installCommand: pnpm install\n  packageManager: pnpm\n\
             \x20 registry:\n    \"@nulogy\": https://registry.npmjs.org/\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("entry.ts"), "export const x = 1;").unwrap();
        let m = load_manifest(&path).expect("manifest loads");
        assert_eq!(m.install.package_manager, None, "installCommand suppresses it");
        assert_eq!(
            m.install.registry.get("@nulogy").map(String::as_str),
            Some("https://registry.npmjs.org/"),
            "registry must survive installCommand"
        );
    }

    #[test]
    fn install_registry_drops_half_empty_pairs() {
        // A blank URL would emit `--config.@x:registry=` and fail the install
        // for a reason the manifest does not show.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("statecraft.yaml");
        std::fs::write(
            &path,
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: react\n\
             install:\n  registry:\n    \"@good\": https://registry.npmjs.org/\n    \"@blank\": \"\"\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("entry.ts"), "export const x = 1;").unwrap();
        let m = load_manifest(&path).expect("manifest loads");
        assert_eq!(m.install.registry.len(), 1);
        assert!(m.install.registry.contains_key("@good"));
    }

    #[test]
    fn rejects_a_manifest_still_carrying_auto_import() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\nautoImport:\n  imports:\n    - vue\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::RemovedAutoImport { .. }), "{err}");
    }

    #[test]
    fn errors_when_plugins_and_plugins_source_both_set() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        std::fs::write(tmp.path().join("p.mjs"), "export default [];").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  plugins: ./p.mjs\n  pluginsSource: |\n    export default [];\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::PluginsConflict { .. }));
    }

    #[test]
    fn errors_when_plugins_path_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  plugins: ./nope.mjs\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::PluginsMissing { .. }));
    }

    #[test]
    fn parses_inline_plugins_source() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  pluginsSource: |\n    import AutoImport from 'unplugin-auto-import/vite';\n    export default [AutoImport({ imports: ['vue'] })];\n",
        );
        let m = load_manifest(&path).unwrap();
        let src = m.build.plugins_source.as_deref().expect("pluginsSource parsed");
        assert!(src.contains("unplugin-auto-import/vite"), "{src}");
        assert!(m.build.plugins_abs.is_none());
        // It sits under `build:`, so it is CI-only and must not reach the
        // editor row.
        assert!(!strip_ci_only_blocks(&m.yaml).contains("pluginsSource"));
    }

    /// Issue #260, end to end: the manifest as it was first written for
    /// `un-pany/v3-admin-vite`. A named `installFrame` export is the obvious
    /// reading and it cost a full build to disprove; it must now cost nothing.
    #[test]
    fn errors_when_frame_install_source_has_no_default_export() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  frameInstallSource: |\n    import { createPinia } from 'pinia';\n    export function installFrame(app) { app.use(createPinia()); }\n",
        );
        let err = load_manifest(&path).unwrap_err();
        let ManifestError::MissingDefaultExport { key, .. } = &err else {
            panic!("expected MissingDefaultExport, got {err}");
        };
        assert_eq!(*key, "frameInstallSource");
        // The message has to name the shape AND the barrel line, or it is the
        // same "correct, and no help" the issue is about.
        let msg = err.to_string();
        assert!(msg.contains("export default (app)"), "{msg}");
        assert!(msg.contains("export { default as installFrame }"), "{msg}");
    }

    #[test]
    fn a_default_exporting_frame_install_source_loads() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  frameInstallSource: |\n    export default function installFrame(app) { return app; }\n",
        );
        load_manifest(&path).expect("a default export must load");
    }

    /// A Vue `frameSource` is exempt: an SFC's default export is implicit, and
    /// a bare `<template>` with no `<script>` is a real wrapper in the corpus
    /// (KonomiTV, modoboa). Checking it would refuse every one of them.
    #[test]
    fn a_vue_frame_source_is_exempt_from_the_default_export_check() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  frameSource: |\n    <template>\n      <v-app><slot /></v-app>\n    </template>\n",
        );
        load_manifest(&path).expect("a Vue SFC frame must load");
    }

    /// ...and a React one is not, since `import-frame.tsx` is a plain module.
    #[test]
    fn a_react_frame_source_without_a_default_export_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: react\n  frameSource: |\n    export const Frame = ({ children }) => children;\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::MissingDefaultExport { key: "frameSource", .. }), "{err}");
    }

    #[test]
    fn plugins_source_without_a_default_export_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  pluginsSource: |\n    export const plugins = [];\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::MissingDefaultExport { key: "pluginsSource", .. }), "{err}");
    }

    /// `entrySource` is a barrel of NAMED exports and is never checked — a
    /// default there would be ignored, not missing.
    #[test]
    fn entry_source_is_never_checked_for_a_default_export() {
        let tmp = tempfile::tempdir().unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  framework: vue\n  entrySource: |\n    export { default as Button } from 'primevue/button';\n",
        );
        load_manifest(&path).expect("a named-export barrel must load");
    }

    #[test]
    fn errors_when_frame_install_and_frame_install_source_both_set() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        std::fs::write(tmp.path().join("i.ts"), "export default () => {};").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  frameInstall: ./i.ts\n  frameInstallSource: |\n    export default (app) => app;\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(err, ManifestError::FrameInstallConflict { .. }));
    }

    #[test]
    fn frame_install_path_resolves_and_missing_errors() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "export const x = 1;").unwrap();
        std::fs::write(tmp.path().join("i.ts"), "export default () => {};").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  frameInstall: ./i.ts\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(m.build.frame_install_abs.as_ref().unwrap().ends_with("i.ts"));
        assert!(m.build.frame_install_source.is_none());
        // ...and the bundle inputs the daemon + CI publish both consume carry it.
        assert!(m.bundle_inputs().frame_install_abs.is_some());

        let missing = write_manifest(
            tmp.path(),
            "source:\n  live: true\nbuild:\n  entry: ./entry.ts\n  framework: vue\n  frameInstall: ./nope.ts\n",
        );
        assert!(matches!(
            load_manifest(&missing).unwrap_err(),
            ManifestError::FrameInstallMissing { .. }
        ));
    }

    #[test]
    fn vue_2_pin_is_rejected_with_a_named_reason() {
        // `2.7.16` is charset-valid, so it used to sail past BadVueVersion and
        // die much later with an error naming neither Vue nor the pin.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let path = write_manifest(
            tmp.path(),
            "source:\n  live: true\nvueVersion: 2.7.16\nbuild:\n  entry: ./entry.ts\n  framework: vue\n",
        );
        let err = load_manifest(&path).unwrap_err();
        assert!(matches!(
            err,
            ManifestError::UnsupportedVueMajor { major: 2, .. }
        ));
        assert!(err.to_string().contains("Vue 3 only"));
    }

    #[test]
    fn strip_build_block_removes_block_and_eject_preamble() {
        let yaml = "name: Foo\nscope: []\n\n# Added by `statecraft eject`. Uncomment + fill in the entry path,\n# then `statecraft publish` reads this block to find the bundle.\nbuild:\n  entry: ./src/index.ts\n  framework: react\n";
        let stripped = strip_build_block(yaml);
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("./src/index.ts"));
        assert!(!stripped.contains("Added by `statecraft eject`"));
        assert!(stripped.contains("name: Foo"));
        assert!(stripped.contains("scope: []"));
    }

    #[test]
    fn strip_build_block_preserves_unrelated_preceding_comment() {
        let yaml = "name: Foo\n\n# This comment is unrelated to build.\nbuild:\n  entry: ./e.ts\n  framework: vue\nscope:\n  - X\n";
        let stripped = strip_build_block(yaml);
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("./e.ts"));
        assert!(stripped.contains("# This comment is unrelated to build."));
        assert!(stripped.contains("scope:"));
        assert!(stripped.contains("- X"));
    }

    #[test]
    fn strip_build_block_noop_when_absent() {
        let yaml = "name: Foo\nscope: []\n";
        assert_eq!(strip_build_block(yaml), yaml);
    }

    #[test]
    fn strip_build_block_handles_trailing_keys_after_block() {
        let yaml = "name: Foo\nbuild:\n  entry: ./e.ts\n  framework: react\n  frame: ./f.tsx\nscope:\n  - A\n";
        let stripped = strip_build_block(yaml);
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("./e.ts"));
        assert!(!stripped.contains("./f.tsx"));
        assert!(stripped.contains("scope:"));
        assert!(stripped.contains("- A"));
    }

    #[test]
    fn rewrite_import_seed_preamble_replaces_when_marker_present() {
        let yaml = "# Local design system. Continuously rebuilt from your repo at:\n#   /repo\n#\n# Statecraft bundles your entry file with Vite on every save and uploads\n# the bundle to the server.\n\nname: Foo\nscope: []\n";
        let out = rewrite_import_seed_preamble(yaml);
        assert!(!out.contains("Continuously rebuilt from your repo"));
        assert!(!out.contains("on every save"));
        assert!(out.contains("Managed by CI"));
        assert!(out.contains("name: Foo"));
        assert!(out.contains("scope: []"));
    }

    #[test]
    fn rewrite_import_seed_preamble_leaves_unmarked_header_alone() {
        let yaml = "# Custom hand-authored comment.\n# Second line of context.\nname: Foo\nscope: []\n";
        assert_eq!(rewrite_import_seed_preamble(yaml), yaml);
    }

    #[test]
    fn rewrite_import_seed_preamble_noop_when_no_header() {
        let yaml = "name: Foo\nscope: []\n";
        assert_eq!(rewrite_import_seed_preamble(yaml), yaml);
    }

    #[test]
    fn strip_build_block_ignores_commented_build_line() {
        let yaml = "name: Foo\n# build: this is just a comment\nscope: []\n";
        let stripped = strip_build_block(yaml);
        assert!(stripped.contains("# build: this is just a comment"));
        assert!(stripped.contains("scope: []"));
    }

    #[test]
    fn strip_ci_only_blocks_removes_tailwind_build_subkey() {
        // Issue #44 fix: the CI manifest carries build-time tailwind
        // config under `tailwind.build:`. The publish strip drops that
        // sub-key; when no sibling `tailwind.render:` exists, the
        // parent `tailwind:` is dropped too (no dangling empty block).
        let yaml = "source:\n  live: true\nbuild:\n  framework: react\n  entry: ./src/components/index.ts\ntailwind:\n  build:\n    mode: v3\n    globalsCss:\n      - src/styles/globals.css\n    config: tailwind.config.ts\nscope:\n  - Button\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("tailwind:"));
        assert!(!stripped.contains("config: tailwind.config.ts"));
        assert!(!stripped.contains("globalsCss"));
        assert!(stripped.contains("source:"));
        assert!(stripped.contains("scope:"));
        assert!(stripped.contains("- Button"));
    }

    #[test]
    fn strip_ci_only_blocks_preserves_tailwind_render() {
        // When both `tailwind.build` (CI) and `tailwind.render` (editor)
        // are present, the strip drops only `build` and leaves `render`
        // (plus the parent `tailwind:` header) intact for the editor to
        // consume from the row YAML.
        let yaml = "source:\n  live: true\ntailwind:\n  build:\n    mode: v3\n    config: tailwind.config.ts\n  render:\n    enabled: true\n    config:\n      theme:\n        extend: {}\nscope:\n  - Button\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(stripped.contains("tailwind:"));
        assert!(stripped.contains("render:"));
        assert!(stripped.contains("enabled: true"));
        assert!(stripped.contains("extend:"));
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("config: tailwind.config.ts"));
        assert!(!stripped.contains("mode: v3"));
    }

    #[test]
    fn strip_ci_only_blocks_removes_install_and_css_engine() {
        let yaml = "source:\n  live: true\nbuild:\n  framework: react\n  entry: ./src/components/index.ts\ninstall:\n  installCwd: .\n  installCommand: pnpm install\n  packageManager: pnpm\ncssEngine: panda\npandaConfig: panda.config.ts\nscope:\n  - Button\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("install:"));
        assert!(!stripped.contains("installCommand"));
        assert!(!stripped.contains("cssEngine: panda"));
        assert!(!stripped.contains("pandaConfig: panda.config.ts"));
        assert!(stripped.contains("source:"));
        assert!(stripped.contains("scope:"));
    }

    #[test]
    fn strip_ci_only_blocks_removes_resolve_conditions() {
        let yaml = "source:\n  live: true\nresolveConditions:\n  - code\n  - source\nscope:\n  - Button\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("resolveConditions:"));
        assert!(!stripped.contains("- code"));
        assert!(stripped.contains("scope:"));
        assert!(stripped.contains("- Button"));
    }

    #[test]
    fn strip_ci_only_blocks_round_trips_ds_import_manifest_layout() {
        // The DS-import worker now emits one document: the editor surface
        // (name/source/styleCache/tokens/fallbackProps/scope/components)
        // FIRST, then the CI-only build tail. The daemon mirrors
        // `strip_ci_only_blocks(this)` onto the row, so the strip must drop
        // the entire build tail and leave a clean editor surface intact —
        // regardless of the build blocks coming last (issue #49 follow-up).
        let yaml = "name: Acme UI\n\nsource:\n  live: true\n\nstyleCache:\n  kind: emotion\n\nstylesheets: []\nglobalCss: \"\"\n\ntokens:\n  colors: {}\n\nfallbackProps:\n  - name: children\n    type: expression\n    label: Content\n\nscope:\n  - Button\n\ncomponents:\n  - label: Button\n    tagName: Button\n    category: Buttons\n    snippet: \"<Button/>\"\n    props: []\n\nbuild:\n  framework: react\n  entry: ./src/index.ts\n\ninstall:\n  packageManager: pnpm\n\ntailwind:\n  build:\n    mode: v4\n    globalsCss:\n      - ./src/g.css\n\ncssEngine: emotion\n\naliases:\n  - name: \"@\"\n    path: ./src\n\nscssShared: ./src/_shared.scss\n\ndefines:\n  - key: FOO\n    value: \"1\"\n";
        let stripped = strip_ci_only_blocks(yaml);
        // Build tail gone.
        assert!(!stripped.contains("build:"), "got {stripped}");
        assert!(!stripped.contains("install:"), "got {stripped}");
        assert!(!stripped.contains("tailwind:"), "got {stripped}");
        assert!(!stripped.contains("cssEngine:"), "got {stripped}");
        assert!(!stripped.contains("aliases:"), "got {stripped}");
        assert!(!stripped.contains("scssShared:"), "got {stripped}");
        assert!(!stripped.contains("defines:"), "got {stripped}");
        // Editor surface intact — incl. the runtime styleCache (NOT cssEngine).
        assert!(stripped.contains("name: Acme UI"), "got {stripped}");
        assert!(stripped.contains("styleCache:"), "got {stripped}");
        assert!(stripped.contains("kind: emotion"), "got {stripped}");
        assert!(stripped.contains("fallbackProps:"), "got {stripped}");
        assert!(stripped.contains("scope:"), "got {stripped}");
        assert!(stripped.contains("- Button"), "got {stripped}");
        assert!(stripped.contains("components:"), "got {stripped}");
        assert!(stripped.contains("snippet:"), "got {stripped}");
    }

    #[test]
    fn strip_ci_only_blocks_preserves_components_and_fallback_props() {
        // The editor's row YAML carries components/fallbackProps that the
        // daemon doesn't read but the editor needs. Make sure stripping
        // CI-only blocks doesn't accidentally take editor fields with it.
        let yaml = "source:\n  live: true\nbuild:\n  framework: react\n  entry: ./e.ts\ntailwind:\n  build:\n    mode: v3\n    config: ./tw.ts\nscope:\n  - Button\nfallbackProps:\n  - name: children\n    type: expression\n    label: Content\ncomponents:\n  - label: Button\n    tagName: Button\n    category: Buttons\n    snippet: \"<Button>x</Button>\"\n    props: []\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("tailwind:"));
        assert!(stripped.contains("fallbackProps:"));
        assert!(stripped.contains("components:"));
        assert!(stripped.contains("label: Button"));
        assert!(stripped.contains("snippet:"));
    }

    #[test]
    fn strip_ci_only_blocks_noop_when_only_editor_fields_present() {
        let yaml = "source:\n  live: true\nscope:\n  - Button\ncomponents: []\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert_eq!(stripped, yaml);
    }

    #[test]
    fn strip_ci_only_blocks_preserves_vue_version() {
        // `vueVersion` is a SHARED key (issue #177): it must survive the strip
        // so it reaches the editor row → canvas importmap, exactly like
        // `source`/`scope`. The build tail around it still goes away.
        let yaml = "framework: vue\nvueVersion: 3.5.13\nsource:\n  live: true\nscope:\n  - Button\nbuild:\n  framework: vue\n  entry: ./e.ts\ninstall:\n  packageManager: pnpm\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(stripped.contains("vueVersion: 3.5.13"), "got {stripped}");
        assert!(!stripped.contains("build:"), "got {stripped}");
        assert!(!stripped.contains("install:"), "got {stripped}");
    }

    #[test]
    fn strip_ci_only_blocks_still_strips_eject_preamble_on_build() {
        let yaml = "name: Foo\nscope: []\n\n# Added by `statecraft eject`. Uncomment + fill in the entry path,\n# then `statecraft publish` reads this block to find the bundle.\nbuild:\n  entry: ./src/index.ts\n  framework: react\ntailwind:\n  build:\n    mode: v3\n    config: ./tw.ts\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("build:"));
        assert!(!stripped.contains("tailwind:"));
        assert!(!stripped.contains("Added by `statecraft eject`"));
        assert!(stripped.contains("name: Foo"));
    }

    #[test]
    fn strip_ci_only_blocks_does_not_strip_eject_preamble_above_other_blocks() {
        // The eject marker only ever sits above build:, never above
        // install:/tailwind:/etc. — if it did somehow appear above one of
        // those, we should NOT strip the comment along with the block
        // (no false positives on hand-written comments that happen to
        // mention statecraft eject).
        let yaml = "name: Foo\n# Hand-authored note mentioning `statecraft eject` above install\ninstall:\n  installCommand: pnpm install\nscope: []\n";
        let stripped = strip_ci_only_blocks(yaml);
        // The install block body is stripped.
        assert!(!stripped.contains("installCommand"));
        // The comment survives — it wasn't above build:, so the eject
        // marker logic doesn't fire on it.
        assert!(stripped.contains("Hand-authored note mentioning"));
        assert!(stripped.contains("scope:"));
    }

    #[test]
    fn entry_path_is_relative_to_manifest_dir() {
        // packages/foo/statecraft.yaml + entry: ./src/index.tsx should
        // resolve to packages/foo/src/index.tsx, not <cwd>/src/index.tsx.
        let tmp = tempfile::tempdir().unwrap();
        let pkg = tmp.path().join("packages").join("foo");
        std::fs::create_dir_all(pkg.join("src")).unwrap();
        std::fs::write(pkg.join("src/index.tsx"), "").unwrap();
        let path = write_manifest(
            &pkg,
            "build:\n  entry: ./src/index.tsx\n  framework: react\n",
        );
        let m = load_manifest(&path).unwrap();
        assert!(m.build.entry_abs.ends_with("packages/foo/src/index.tsx"));
    }

    #[test]
    fn entry_path_resolves_against_a_given_root() {
        // A manifest kept outside the repo resolves its paths against the
        // repo it names, not its own folder.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::write(repo.join("src/index.tsx"), "").unwrap();
        let elsewhere = tmp.path().join("statecraft");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let path = write_manifest(
            &elsewhere,
            "build:\n  entry: ./src/index.tsx\n  framework: react\n",
        );
        assert!(load_manifest(&path).is_err(), "the manifest's own folder has no entry");
        let m = load_manifest_with_root(&path, Some(&repo)).unwrap();
        assert!(m.build.entry_abs.ends_with("repo/src/index.tsx"));
        assert!(m.path.starts_with(elsewhere.canonicalize().unwrap()));
    }
}
