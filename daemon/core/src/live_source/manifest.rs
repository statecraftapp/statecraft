//! Repo-authored `statecraft.yaml` manifest parser for `statecraft publish`
//! and the desktop daemon.
//!
//! The full schema is enforced server-side (`src/adapters/yamlSchema.ts`); this
//! parser extracts the build/install config (`build:`, `install:`, etc.) and
//! optional `scope:` list while preserving the raw YAML string for upload.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::importer::bundler::Framework;

/// Parsed manifest: original YAML text plus build/install config and `scope:`.
/// Full schema validation happens server-side in `src/adapters/yamlSchema.ts`.
#[derive(Debug)]
pub struct Manifest {
    /// Non-fatal load findings (e.g. unrecognised keys ignored by serde).
    pub warnings: Vec<crate::importer::BuildWarning>,
    /// Absolute path the manifest was loaded from; used to resolve `build.entry` and `build.frame`.
    pub path: PathBuf,
    /// Original YAML body, byte-identical to disk, uploaded by `publish`.
    pub yaml: String,
    /// Top-level `name:` display name (`None` falls back to a slug-derived name).
    pub name: Option<String>,
    /// Top-level `slug:` target design-system row (`None` requires `--slug` on `publish`).
    pub slug: Option<String>,
    /// Top-level `repo:`, saved with the design system so the team server can fetch and run it.
    pub repo: Option<ManifestRepo>,
    pub build: ManifestBuild,
    /// Top-level `vueVersion:` pinning scratch `@vue/compiler-sfc` and the iframe runtime
    /// (`None` uses `DEFAULT_VUE_VERSION`). Ignored for React. Preserved by `strip_ci_only_blocks`.
    pub vue_version: Option<String>,
    /// Top-level `peers:` importmap pins; preserved by `strip_ci_only_blocks`. See `ManifestPeer`.
    pub peers: Vec<ManifestPeer>,
    /// Hand-authored identifiers exposed to state JSX; diffed against bundle exports at publish time.
    pub scope: Vec<String>,
    /// Top-level `scopeNamespace:` whole-module alias. Read to suppress `scope_empty` warnings.
    pub scope_namespace: Option<String>,
    /// Families declared in top-level `fonts:`. Server-owned (preserved by `strip_ci_only_blocks`);
    /// read here so missing-face warnings account for fonts injected by the frame head.
    pub font_families: Vec<String>,
    /// Whether top-level `stylesheets:` is non-empty. Read so missing-face warnings hedge when
    /// external stylesheets may supply faces.
    pub has_stylesheets: bool,
    /// Whether `styleCache.kind` names a runtime CSS-in-JS library (`emotion`, `styled-components`),
    /// which emits no CSS file and skips the empty-CSS warning.
    pub runtime_style_cache: bool,
    /// Bundle exports referenced by `providers` (`import`, and the leading identifier of `$ref` /
    /// `$factory`). Excluded from scope mismatch warnings.
    pub provider_names: Vec<String>,
    /// Combined UnoCSS safelist: `unocss.build.safelist` plus icon utility classes harvested from
    /// `components[].snippet`.
    pub unocss_extra_safelist: Vec<String>,
    /// Top-level `cssEngine:` (`vanilla-extract`, `linaria`, `pigment-css`, `stylex`, `compiled`,
    /// `macaron`, `panda`). Validated against the registry at load time.
    pub css_engine: Option<String>,
    /// Top-level `pandaConfig:` repo-relative path to `panda.config.*`. Required for `cssEngine: panda`.
    pub panda_config: Option<String>,
    /// Top-level `cssEngineImports:` extra side-effect imports prepended to the scratch entry
    /// alongside registry defaults. Required for `cssEngine: panda`.
    pub css_engine_imports: Vec<String>,
    /// Top-level `cssEngineImportsReplaceDefaults:`. When `true`, skips registry-default
    /// `entry_imports` and prepends only `css_engine_imports`.
    pub css_engine_imports_replace_defaults: bool,
    /// Resolved `tailwind.build:` sub-block. The sibling `tailwind.render:` sub-block is
    /// editor-only runtime Play CDN config and is preserved by `strip_ci_only_blocks`.
    pub tailwind_build: Option<ManifestTailwindBuild>,
    /// Resolved `unocss.build:` sub-block, threaded into `LiveBundleSpec.unocss_build`.
    pub unocss_build: Option<ManifestUnocssBuild>,
    pub install: ManifestInstall,
    /// Top-level `aliases:` Vite `resolve.alias` entries.
    pub aliases: Vec<ManifestAlias>,
    /// Top-level `resolveConditions:` extra Vite `resolve.conditions`.
    pub resolve_conditions: Vec<String>,
    /// Top-level `scssShared:` repo-relative SCSS files prepended in order to every
    /// `<style lang="scss">` block. Accepts a scalar or list in YAML.
    pub scss_shared: Vec<String>,
    /// Top-level `scssLoadPaths:` repo-relative directories added to Sass's load path
    /// (`css.preprocessorOptions.scss.loadPaths`).
    pub scss_load_paths: Vec<String>,
    /// Top-level `defines:` Vite `define:` build-time globals.
    pub defines: Vec<ManifestDefine>,
}

/// UnoCSS build configuration from `unocss.build:`. Paths stay repo-relative and
/// are resolved against `repo_root` when emitting the scratch config (they are not
/// canonicalised here because `uno.config.ts` may not exist on disk yet).
#[derive(Debug, Clone)]
pub struct ManifestUnocssBuild {
    /// Repo-relative path to `uno.config.{ts,js,mjs,cjs}`; when `None`, UnoCSS searches `repo_root`.
    pub config: Option<String>,
    /// Repo-relative CSS files imported alongside `virtual:uno.css`.
    pub globals_css: Vec<String>,
    /// UnoCSS preset names (`uno`, `attributify`, `icons`, etc.), mapped to `@unocss/preset-<name>`
    /// and `preset<Pascal>()`. When empty, `uno.config.*` owns preset selection.
    pub presets: Vec<String>,
    /// Extra class names to emit CSS for regardless of repo scanning (e.g. `presetIcons` names
    /// like `i-mdi:server` used in Backend states).
    pub safelist: Vec<String>,
}

/// Tailwind build configuration from `tailwind.build:`. Paths are canonicalised
/// against the manifest directory at load time.
#[derive(Debug, Clone)]
pub struct ManifestTailwindBuild {
    /// `"v3"`, `"v4"`, or `"none"`; parsed via `TailwindMode::from_sidecar`.
    pub mode: String,
    /// Absolute paths to globals CSS files `@import`ed by the bundler.
    pub globals_css: Vec<PathBuf>,
    /// Absolute path to `tailwind.config.{ts,js,mjs,cjs}`. Required for `v3`; ignored for `v4`/`none`.
    pub config: Option<PathBuf>,
    /// Absolute-path glob patterns appended to Tailwind's `content:` array via a generated
    /// wrapper config. Kept as strings because globs cannot be canonicalised.
    pub content: Vec<String>,
}

#[derive(Debug)]
pub struct ManifestBuild {
    /// Absolute path to the bundle entry, resolved against the manifest directory.
    pub entry_abs: PathBuf,
    /// Inline entry module source (`build.entrySource`). When set, the bundler synthesises
    /// a scratch barrel and ignores `entry_abs`.
    pub entry_source: Option<String>,
    pub framework: Framework,
    /// Absolute path to the optional provider wrapper (`build.frame`).
    pub frame_abs: Option<PathBuf>,
    /// Inline frame wrapper source (`build.frameSource`); mutually exclusive with `frame_abs`.
    pub frame_source: Option<String>,
    /// Extension hint for `frame_source` (`tsx`, `jsx`, `vue`); defaults from `framework` when `None`.
    pub frame_language: Option<String>,
    /// Absolute path to the optional app-install hook (`build.frameInstall`).
    pub frame_install_abs: Option<PathBuf>,
    /// Inline app-install hook source (`build.frameInstallSource`); mutually exclusive with `frame_install_abs`.
    pub frame_install_source: Option<String>,
    /// Absolute path to a module default-exporting an array of Vite plugins (`build.plugins`).
    /// Same trust model as `workspaceBuildCommand`.
    pub plugins_abs: Option<PathBuf>,
    /// Inline plugin-array source (`build.pluginsSource`); mutually exclusive with `plugins_abs`.
    pub plugins_source: Option<String>,
    /// `build.extraPackages`: npm packages (`name` -> semver range) installed into the build scratch.
    /// See `LiveBundleSpec::extra_packages`.
    pub extra_packages: std::collections::BTreeMap<String, String>,
    /// Repo-native bundler options (`build.bundler`). `None` uses the built-in bundler.
    pub native: Option<crate::importer::native_build::NativeBuildOptions>,
}

/// Install configuration from top-level `install:`, shared by desktop daemon and CI publish.
/// `installCommand` suppresses `packageManager` and `skipInstall` at parse time.
#[derive(Debug, Clone, Default)]
pub struct ManifestInstall {
    /// Path relative to the manifest directory (may contain `../`) where install runs.
    /// `None` uses the manifest directory.
    pub install_cwd: Option<String>,
    /// Verbatim install command; suppresses `package_manager` and `skip_install` when set.
    pub install_command: Option<String>,
    /// `npm` / `pnpm` / `yarn` / `bun`. `None` reads `packageManager` from `package.json`;
    /// lockfiles are never read.
    pub package_manager: Option<String>,
    /// Version suffix from `install.packageManager` (e.g. `12.3.4` in `pnpm@12.3.4`),
    /// run through Corepack for pnpm and Yarn.
    pub package_manager_version: Option<String>,
    /// Top-level `env:` applied to install, workspace build, bundler, and dev server processes.
    pub env: std::collections::BTreeMap<String, String>,
    /// Top-level `node:` version and optional version manager. Only pre-installed versions are
    /// used; without a manager, the active Node must match.
    pub node: Option<crate::node_manager::NodeBlock>,
    pub skip_install: bool,
    pub run_install_scripts: bool,
    /// Shell command run after install and before `vite build` (monorepos).
    pub workspace_build_command: Option<String>,
    /// Scope -> registry URL overrides, passed as CLI install flags (pnpm ignores env vars
    /// when `.npmrc` disagrees). Scoped entries are supported for npm/pnpm only; yarn/bun
    /// emit `registry_scope_unsupported` (see `bundler::registry_support_warnings`).
    /// `BTreeMap` keeps flag ordering deterministic.
    pub registry: std::collections::BTreeMap<String, String>,
}

/// One Vite `resolve.alias` entry from top-level `aliases:`.
/// Mirrors [`crate::importer::bundler::BundleAlias`].
#[derive(Debug, Clone)]
pub struct ManifestAlias {
    pub name: String,
    pub target: crate::importer::bundler::AliasTarget,
}

/// One entry from top-level `peers:` pinning a bare specifier for the design system.
///
/// Preserved by `strip_ci_only_blocks`: the build externalises `specifier` as a bare
/// import, and the stored row carries `url` for the frame importmap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestPeer {
    pub specifier: String,
    pub url: String,
}

/// One Vite `define:` entry from top-level `defines:`. `value` is JSON-encoded
/// and embedded verbatim into the scratch `vite.config.mjs`.
#[derive(Debug, Clone)]
pub struct ManifestDefine {
    pub key: String,
    pub value: String,
}

/// Top-level `repo:` block (author-supplied, never inferred).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ManifestRepo {
    /// Full repository URL (https, http, or SSH); see [`crate::git_address::parse_repo_address`].
    pub url: String,
    /// Branch to fetch (`None` uses the default branch).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Subdirectory holding this manifest (`None` is the repo root).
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
    #[error("manifest at {path}: build.bundler must be `builtin`, `legacy`, `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro`, got `{got}`")]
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

/// Server-owned top-level keys validated by `src/adapters/yamlSchema.ts` and
/// not consumed here. Matched on the first dotted/indexed segment so nested
/// paths (e.g. `components[0].snippet`) are not flagged as unknown.
const SERVER_OWNED_KEYS: &[&str] = &[
    "additionalModules",
    "assets",
    "components",
    "docs",
    "fallbackProps",
    "fonts",
    "globalCss",
    "handoff",
    "providers",
    "shadcnTheme",
    "scopeNamespace",
    "styleCache",
    "stylesheets",
    "themeModes",
    "tokens",
    "typography",
];

/// Known build-time keys as reported by `serde_ignored`, used for "did you mean" hints.
const KNOWN_BUILD_KEYS: &[&str] = &[
    "aliases",
    "build.bundler",
    "build.bundlerArgs",
    "build.bundlerConfig",
    "build.bundlerConfigIndex",
    "build.bundlerRoot",
    "build.classScanner",
    "build.devServerMemoryMb",
    "build.entry",
    "build.entrySource",
    "build.extraPackages",
    "build.frame",
    "build.frameInstall",
    "build.frameInstallSource",
    "build.frameLanguage",
    "build.frameSource",
    "build.framework",
    "build.pluginFilter",
    "build.plugins",
    "build.pluginsSource",
    "build.styles",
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
    "repo.branch",
    "repo.path",
    "repo.url",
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

/// Emit one warning per unrecognised non-server-owned key, with a suggestion
/// when a known build key is close.
fn unknown_key_warnings(ignored: &[String]) -> Vec<crate::importer::BuildWarning> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for path in ignored {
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

/// Warn when `additionalModules:` is declared on a live manifest.
///
/// `additionalModules` entries load from esm.sh against host externals
/// (`reactAdditionalModuleLoads` in `src/adapters/resolver.ts`), while the live
/// bundle carries the repo's own styling runtime, causing duplicate instances.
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

/// Find the closest known build key for an unrecognised key: first by matching
/// flattened suffix/namespace-leaf forms (e.g. `tailwindMode` -> `tailwind.build.mode`),
/// then by edit distance against the full path.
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
        for start in 0..segs.len() {
            if norm(&segs[start..].join("")) == target {
                return Some(known);
            }
        }
        // Namespace glued directly onto leaf (e.g. `tailwind` + `mode` = `tailwindmode`).
        if segs.len() > 2 {
            let glued = format!("{}{}", segs[0], segs[segs.len() - 1]);
            if norm(&glued) == target {
                return Some(known);
            }
        }
    }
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

/// Detect a known build key written in the wrong block (e.g. `build.defines`
/// instead of top-level `defines`). Matches by exact leaf segment; ties among
/// multiple namespaces (e.g. `tailwind.build.config` vs `unocss.build.config`)
/// return `None` and fall through to a warning.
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

/// Strip `serde_ignored`'s `?` segments for `Option<T>` wrappers (e.g. `build.?.defines` -> `build.defines`).
fn normalise_ignored_path(path: &str) -> String {
    path.split('.')
        .filter(|seg| *seg != "?")
        .collect::<Vec<_>>()
        .join(".")
}

/// Return candidate key prefixes of an ignored leaf path, longest first.
/// Stops at the first indexed segment (`[n]`) since children beneath it belong
/// to the ignored value rather than the manifest schema.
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

/// Return the first misplaced key as `(as_written, expected)`.
/// Skips keys whose expected location is also present in `doc` (e.g. top-level
/// `framework: vue` alongside `build.framework: vue`).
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

fn key_leaf(path: &str) -> &str {
    path.rsplit('.').next().unwrap_or(path)
}

fn key_place(path: &str) -> String {
    match path.rsplit_once('.') {
        Some((parent, _)) => format!("a `{parent}:` key"),
        None => "a top-level key".to_string(),
    }
}

/// Two-row Levenshtein distance.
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

/// Read and parse a manifest from disk, resolving build paths against its directory.
pub fn load_manifest(path: &Path) -> Result<Manifest, ManifestError> {
    load_manifest_with_root(path, None)
}

/// Read the trimmed top-level `slug:` from `path` without running path checks.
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

/// Handoff verification config extracted from a manifest without running path checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffCheckDeclared {
    /// Trimmed `install.verifyCommand`.
    pub verify_command: Option<String>,
    /// True when `install.workspaceBuildCommand` is set (pre-bundle build, not the handoff check).
    pub has_workspace_build_command: bool,
    /// `install.installCwd` resolved against the manifest directory, or the manifest directory.
    pub install_dir: PathBuf,
}

/// Read handoff check config from `path`; returns `None` if missing or invalid YAML.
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

/// Like [`load_manifest`], but resolves relative paths against `root` when provided
/// instead of the manifest's directory (used when the manifest lives outside the repo).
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

    // Collect unconsumed keys via `serde_ignored` instead of `deny_unknown_fields`
    // so server-owned keys (`SERVER_OWNED_KEYS`) are allowed while misplaced or
    // unknown build keys are still caught.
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
    // Misplaced known build keys hard-fail; unknown keys warn to tolerate version skew.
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

    // Validate `source:` shape up front so invalid forms (e.g. `kind: live`) fail before install/build.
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

    let manifest_dir = root
        .as_deref()
        .unwrap_or_else(|| abs.parent().unwrap_or_else(|| Path::new(".")));

    // When `workspaceBuildCommand` is set, defer entry/alias existence checks until
    // `build_live_bundle` runs that command (entry shape is still checked here).
    let defer_entry_existence = parsed
        .install
        .as_ref()
        .and_then(|i| i.workspace_build_command.as_deref())
        .map(|c| !c.trim().is_empty())
        .unwrap_or(false);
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
    // `entry_abs` is unused when `entry_source` is set; the bundler synthesises a scratch module.
    let entry_abs = match (raw_entry, entry_source.as_deref()) {
        (None, None) => return Err(ManifestError::EntryTargetMissing { path: abs.clone() }),
        (None, Some(_)) => manifest_dir.to_path_buf(),
        (Some(entry), _) => {
            let entry_resolved = resolve_relative(manifest_dir, entry);
            match entry_resolved.canonicalize() {
                Ok(p) => p,
                Err(_) if defer_entry_existence && entry_has_file_shape(entry) => {
                    // Canonicalise the existing prefix so `entry_abs` stays symlink-consistent
                    // with `repo_root` for the bundler's lexical `pathdiff_from`.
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

    // These inline source blocks are re-exported via `export { default as ... }`,
    // so require a default export at load time (`entrySource` uses `export *` instead).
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
            // Vue SFCs have an implicit default export (including `<template>`-only files).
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

    // Reject `cssEngine: unocss` with a pointer to the `unocss.build:` block.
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

    // Mode-specific Tailwind requirements (v3 config, globalsCss) are checked at
    // `build_live_bundle` preflight; `tailwind.render:` is preserved for the server row.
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
            // Content globs cannot be canonicalised; join relative patterns onto `manifest_dir`.
            let resolved_content: Vec<String> = t
                .content
                .iter()
                .map(|pat| {
                    let p = Path::new(pat);
                    if p.is_absolute() || pat.starts_with('/') {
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

    // UnoCSS paths remain repo-relative strings; see `ManifestUnocssBuild`.
    let unocss_build = parsed.unocss.and_then(|u| u.build).map(|u| ManifestUnocssBuild {
        config: u.config.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        globals_css: u.globals_css,
        presets: u.presets,
        safelist: u.safelist,
    });

    // Server-owned keys read only for diagnostics and UnoCSS icon safelisting.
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
            (None, Some(src)) => crate::importer::bundler::AliasTarget::Source(src.to_string()),
            (Some(p), None) => {
                let resolved = resolve_relative(manifest_dir, p);
                // Defer existence past `workspaceBuildCommand` (e.g. Nuxt `#build` -> `.nuxt/`);
                // the bundler re-checks after that command runs.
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

    let resolve_conditions: Vec<String> = parsed
        .resolve_conditions
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // Preserve `scssShared` order: Sass `@import` order is significant.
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

    // Restrict `vueVersion` to semver chars because it is interpolated into scratch `package.json`;
    // npm existence is checked by `assert_devdep_ranges_resolvable` at preflight.
    let vue_version = match parsed.vue_version {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else if trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
            {
                // Reject explicit Vue < 3 majors up front; ranges/tags pass through.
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

    // Validate `peers:` before install (locked specifiers and non-esm.sh URLs blocked by CSP).
    // Later entry wins on duplicate specifier.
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

    // Later entry wins on duplicate `defines` key.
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
        // esbuild embeds `define` values verbatim and only accepts JSON literals or entity names.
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

    // `extraPackages` is written verbatim into scratch `package.json`.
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

/// Parse and validate `node:`. `version` is required; when `manager` is set,
/// `version` must be a full 3-part semver (`22.12.0`). Without a manager, `22`
/// or `22.12` is also accepted.
fn parse_node(abs: &Path, raw: NodeRaw) -> Result<crate::node_manager::NodeBlock, ManifestError> {
    let manager_raw = raw.manager.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    // Reject YAML numbers (e.g. unquoted `22.10` parsed as `22.1`).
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

/// Parse and validate `install:`. `installCommand` suppresses `packageManager` and `skipInstall`.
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

    // Accepts `pnpm` or `pnpm@12.3.4`.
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

    // Drop blank scope/URL pairs so we never emit `--config.@x:registry=`.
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
            // Kept alongside `installCommand` (default entry is passed via `npm_config_registry`).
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

/// Leading comment seeded on freshly-generated `statecraft.yaml` files.
/// Must contain a phrase from [`IMPORT_SEED_PREAMBLE_MARKERS`] so
/// [`rewrite_import_seed_preamble`] recognises it.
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

/// Inputs to [`render_manifest_yaml`]; rendered YAML round-trips through [`load_manifest`].
pub struct ManifestRenderArgs<'a> {
    pub name: &'a str,
    /// Top-level `slug:` (`None` omits it).
    pub slug: Option<&'a str>,
    /// `"react"` or `"vue"`.
    pub framework: &'a str,
    /// Manifest-dir-relative entry path (e.g. `./src/index.ts`).
    pub entry: &'a str,
    /// `build.bundler` (`None` omits it and uses the built-in bundler).
    pub bundler: Option<&'a str>,
    /// `build.bundlerConfig` (manifest-dir-relative).
    pub bundler_config: Option<&'a str>,
    pub frame: Option<&'a str>,
    pub frame_source: Option<&'a str>,
    pub frame_language: Option<&'a str>,
    /// Manifest-dir-relative path to a Vue app-install hook (`--frame-install`).
    pub frame_install: Option<&'a str>,
    /// Path to a module exporting an array of extra Vite plugins.
    pub plugins: Option<&'a str>,
    /// Inline plugin-array source (mutually exclusive with `plugins`).
    pub plugins_source: Option<&'a str>,
    /// Extra scratch packages (`name` -> semver range), emitted for round-trip parity.
    pub extra_packages: &'a std::collections::BTreeMap<String, String>,
    /// Optional exact Vue version pin (`--vue-version`); `None` omits `vueVersion:`. Vue only.
    pub vue_version: Option<&'a str>,
    /// Per-design-system importmap pins, emitted for round-trip parity.
    pub peers: &'a [ManifestPeer],
    pub install: &'a ManifestInstall,
    pub aliases: &'a [ManifestAlias],
    pub resolve_conditions: &'a [String],
    pub scss_shared: &'a [String],
    pub scss_load_paths: &'a [String],
    pub defines: &'a [ManifestDefine],
    /// `"v3"` / `"v4"` (`None` omits `tailwind.build:`).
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

/// Render a `statecraft.yaml` from [`ManifestRenderArgs`], omitting default sections.
pub fn render_manifest_yaml(args: &ManifestRenderArgs) -> String {
    let mut out = String::new();
    out.push_str(IMPORT_SEED_PREAMBLE);
    out.push_str("\n\n");

    out.push_str(&format!("name: {}\n", yaml_scalar(args.name)));
    if let Some(slug) = args.slug {
        out.push_str(&format!("slug: {}\n", yaml_scalar(slug)));
    }
    // Emit top-level `framework:` for non-react (React is the server default).
    if args.framework != "react" {
        out.push_str(&format!("framework: {}\n", args.framework));
    }
    if let Some(v) = args.vue_version {
        out.push_str(&format!("vueVersion: {}\n", yaml_scalar(v)));
    }
    if !args.peers.is_empty() {
        out.push_str("peers:\n");
        for peer in args.peers {
            out.push_str(&format!("  - specifier: {}\n", yaml_scalar(&peer.specifier)));
            out.push_str(&format!("    url: {}\n", yaml_scalar(&peer.url)));
        }
    }
    out.push_str("source:\n  live: true\n\n");
    out.push_str("scope: []\n\n");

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
    // Emit a single entry as a scalar to keep diffs clean for common manifests.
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

/// Format a YAML scalar, double-quoting via JSON when YAML would otherwise misparse it.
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

/// Append a YAML literal block scalar (`key: |`) at `key_indent`, body indented by +2.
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

/// Basic shape check for deferred `build.entry` paths (must look like a file with an extension).
/// Existence is verified after `workspaceBuildCommand` runs.
fn entry_has_file_shape(entry: &str) -> bool {
    let trimmed = entry.trim();
    if trimmed.is_empty() || trimmed.ends_with('/') || trimmed.ends_with('\\') {
        return false;
    }
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed);
    matches!(base.rsplit_once('.'), Some((stem, ext)) if !stem.is_empty() && !ext.is_empty())
}

/// Check that `source:` has exactly one valid discriminator from `SourceInputZ`
/// in `src/adapters/yamlSchema.ts` (`live`, `none`, `css`, `npm`, `host`).
/// Full per-variant validation stays on the server.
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

/// Check whether `value` matches esbuild's `define` contract (JSON literal or dotted JS identifier).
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

/// Extract leading integer major version (`3.5.13` -> `Some(3)`), or `None` for ranges/tags.
fn leading_major(version: &str) -> Option<u32> {
    let digits: String = version.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

/// Canonicalize the deepest existing ancestor of `path` and re-join the missing tail.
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

/// Owned bundle inputs derived from a [`Manifest`], shared by `build_loop` and `publish.rs`.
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
    /// Optional exact Vue version pin (`None` uses `DEFAULT_VUE_VERSION`).
    pub vue_version: Option<String>,
    /// Specifiers from `peers:`, appended to rollup externals.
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
    /// Registry-validated CSS engine id; resolved via `css_engines::lookup`.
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
    /// Build a [`crate::importer::bundler::LiveBundleSpec`] shared by the daemon build loop,
    /// `statecraft publish`, and `statecraft design-system serve`.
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
    /// Bundle inputs for the sync daemon's live builds: sets `leave_repo_unchanged`
    /// so nothing is installed or built inside the user's checkout.
    pub fn live_build_inputs(&self) -> ManifestBundleInputs {
        let mut inputs = self.bundle_inputs();
        inputs.install.leave_repo_unchanged = true;
        inputs
    }

    /// Build owned bundle inputs for this manifest (assumes UTF-8 paths).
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

/// Legacy marker written by the retired `statecraft eject` command above `build:`.
/// Kept so `strip_top_level_block` still strips those headers on publish.
const EJECT_BUILD_COMMENT_MARKER: &str = "Added by `statecraft eject`";

/// Phrases identifying an import-seeded leading comment block so
/// [`rewrite_import_seed_preamble`] only rewrites generated preambles.
const IMPORT_SEED_PREAMBLE_MARKERS: &[&str] = &[
    "Statecraft rebuilds it from your repo each time you save",
    "Continuously rebuilt from your repo",
    "Statecraft bundles your entry file with Vite on every save",
];

/// Replacement preamble for CI-managed manifests.
pub const CI_MANIFEST_PREAMBLE: &str = "\
# Statecraft design-system manifest — committed to your repo and
# consumed by `statecraft design-system publish` from CI. On each publish the bundle
# at `build.entry` is rebuilt + uploaded, and this YAML body is written
# to the row's manifest. The web editor shows it read-only with a
# `Managed by CI` banner — edit this file (PR-reviewed) instead.
#
# Expose component names through `scope:` so they're available to state
# JSX on the canvas.";

/// Replace an import-seeded leading comment block with [`CI_MANIFEST_PREAMBLE`].
/// Leaves user-authored leading comments unchanged.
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
    /// Path of this manifest inside its repository, if `repo:` is set.
    pub fn path_in_repo(&self) -> Option<String> {
        self.repo.as_ref().map(|r| r.manifest_path_in_repo(&self.path))
    }
}

impl ManifestRepo {
    /// Manifest filename joined under `self.path`.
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

/// Validate `repo.url` with [`crate::git_address`] (allowing private hosts and SSH;
/// the server enforces host policy) and trim optional fields.
fn validate_repo(path: &Path, repo: ManifestRepo) -> Result<ManifestRepo, ManifestError> {
    let url = repo.url.trim().to_string();
    let opts = crate::git_address::GitHostOptions { allow_private: true, allow_ssh: true };
    if let Err(e) = crate::git_address::parse_repo_address(&url, opts) {
        return Err(ManifestError::BadRepoUrl { path: path.to_path_buf(), got: repo.url, why: e.message });
    }
    let trimmed = |v: Option<String>| v.map(|s| s.trim().trim_matches('/').to_string()).filter(|s| !s.is_empty());
    Ok(ManifestRepo { url, branch: trimmed(repo.branch), path: trimmed(repo.path) })
}

/// Strip the top-level `build:` block (and any preceding legacy eject-marker comment)
/// via line scan, preserving unrelated comments and formatting.
pub fn strip_build_block(yaml: &str) -> String {
    strip_top_level_block(yaml, "build")
}

/// Strip CI/build-only blocks before uploading YAML to Backend.
/// Drops `tailwind.build:` while preserving `tailwind.render:` and unrelated comments.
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
        // Stored on the design system record separately from the YAML body.
        "repo",
        "node",
    ];
    let mut out = yaml.to_string();
    for key in CI_ONLY {
        out = strip_top_level_block(&out, key);
    }
    out = strip_nested_block(&out, "tailwind", "build");
    // UnoCSS has no `render:` sibling; switch to `strip_nested_block("unocss", "build")` if one is added.
    out = strip_top_level_block(&out, "unocss");
    out
}

/// Strip a 2-space-indented `<child>:` sub-block from a column-0 `<parent>:` block,
/// dropping `<parent>:` too if no non-comment sub-keys remain.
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

    let mut parent_end = parent_idx + 1;
    while parent_end < lines.len() {
        let l = lines[parent_end];
        if l.is_empty() || l.starts_with(' ') || l.starts_with('\t') {
            parent_end += 1;
        } else {
            break;
        }
    }

    let child_idx = (parent_idx + 1..parent_end).find(|i| {
        let l = lines[*i];
        l.starts_with(&child_prefix) && !l.trim_start().starts_with('#')
    });
    let Some(child_idx) = child_idx else {
        return yaml.to_string();
    };

    let mut child_end = child_idx + 1;
    while child_end < parent_end {
        let l = lines[child_end];
        if l.is_empty() {
            child_end += 1;
            continue;
        }
        if l.starts_with("    ") || l.starts_with("\t\t") {
            child_end += 1;
            continue;
        }
        break;
    }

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

/// Strip a column-0 `<key>:` block (and its indented/blank continuation lines)
/// via line scan to preserve comments and formatting. For `build:`, also strips
/// an immediately preceding comment block containing [`EJECT_BUILD_COMMENT_MARKER`].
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

/// YAML field accepting either a single string or a list of strings.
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

/// Raw serde representation of the fields `load_manifest` consumes.
/// Server-owned keys are validated by `src/adapters/yamlSchema.ts`.
#[derive(Debug, Deserialize)]
struct ManifestRaw {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    repo: Option<ManifestRepo>,
    build: Option<BuildRaw>,
    #[serde(rename = "vueVersion", default)]
    vue_version: Option<String>,
    #[serde(default)]
    peers: Vec<PeerRaw>,
    #[serde(default)]
    scope: Option<Vec<String>>,
    /// Server-owned; read here only to suppress `scope_empty` warnings.
    #[serde(rename = "scopeNamespace", default)]
    scope_namespace: Option<String>,
    #[serde(rename = "cssEngine", default)]
    css_engine: Option<String>,
    #[serde(rename = "pandaConfig", default)]
    panda_config: Option<String>,
    #[serde(rename = "cssEngineImports", default)]
    css_engine_imports: Vec<String>,
    #[serde(rename = "cssEngineImportsReplaceDefaults", default)]
    css_engine_imports_replace_defaults: bool,
    #[serde(default)]
    tailwind: Option<TailwindRaw>,
    #[serde(default)]
    unocss: Option<UnocssRaw>,
    install: Option<InstallRaw>,
    #[serde(default)]
    env: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    node: Option<NodeRaw>,
    #[serde(default)]
    aliases: Vec<AliasRaw>,
    /// Rejected at load time; replaced by `build.pluginsSource`.
    #[serde(rename = "autoImport", default)]
    removed_auto_import: Option<serde_yaml::Value>,
    #[serde(rename = "resolveConditions", default)]
    resolve_conditions: Vec<String>,
    #[serde(rename = "scssShared", default)]
    scss_shared: StringOrVec,
    #[serde(rename = "scssLoadPaths", default)]
    scss_load_paths: StringOrVec,
    #[serde(default)]
    defines: Vec<DefineRaw>,
    /// Parsed only to validate the discriminator shape before install/build.
    #[serde(default)]
    source: Option<serde_yaml::Value>,
    /// Server-owned; opaque value read only for the `additional_modules_not_shared` warning.
    #[serde(rename = "additionalModules", default)]
    additional_modules: Option<serde_yaml::Value>,
    /// Server-owned; read for missing-face warnings (`Manifest::font_families`).
    #[serde(default)]
    fonts: Vec<FontRaw>,
    /// Server-owned; read for missing-face warnings.
    #[serde(default)]
    stylesheets: Vec<String>,
    /// Server-owned; read so the empty-CSS warning skips runtime CSS-in-JS libraries.
    #[serde(rename = "styleCache", default)]
    style_cache: Option<StyleCacheRaw>,
    /// Server-owned; read so the scope warning skips provider-only exports.
    #[serde(default)]
    providers: Vec<serde_yaml::Value>,
    /// Server-owned; read to harvest icon classes from `components[].snippet`.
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
    /// Handoff check command (not run by builds); see [`read_handoff_check`].
    #[serde(rename = "verifyCommand", default)]
    verify_command: Option<String>,
    /// Scope -> registry URL (`default` or `*` sets the base registry).
    #[serde(default)]
    registry: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct NodeRaw {
    #[serde(default)]
    manager: Option<String>,
    /// Kept as `serde_yaml::Value` to detect unquoted numeric versions like `22.10`.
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
    /// Repo-relative path (mutually exclusive with `source`).
    #[serde(default)]
    path: Option<String>,
    /// Inline module source written into scratch (mutually exclusive with `path`).
    #[serde(default)]
    source: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DefineRaw {
    key: String,
    value: String,
}

#[derive(Debug, Deserialize)]
struct FontRaw {
    #[serde(default)]
    family: Option<String>,
}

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
    /// Mutually exclusive with `entrySource`; exactly one must be set.
    #[serde(default)]
    entry: Option<String>,
    framework: String,
    frame: Option<String>,
    /// Inline frame wrapper source (mutually exclusive with `frame`); relative imports
    /// resolve against the repo root.
    #[serde(rename = "frameSource", default)]
    frame_source: Option<String>,
    /// Extension for `frameSource` (`tsx`/`jsx`/`vue`); defaults from `framework`.
    #[serde(rename = "frameLanguage", default)]
    frame_language: Option<String>,
    /// Inline entry source (mutually exclusive with `entry`). Star-re-exported by the
    /// barrel (`export *`), so named exports are required and colliding names are dropped per ESM.
    #[serde(rename = "entrySource", default)]
    entry_source: Option<String>,
    /// Repo-relative Vue app-install hook `(app) => void`, re-exported as `installFrame`.
    #[serde(rename = "frameInstall", default)]
    frame_install: Option<String>,
    /// Inline app-install hook source (mutually exclusive with `frameInstall`).
    #[serde(rename = "frameInstallSource", default)]
    frame_install_source: Option<String>,
    /// Repo-relative module default-exporting an array of Vite plugins.
    #[serde(default)]
    plugins: Option<String>,
    /// Inline plugin-array source (mutually exclusive with `plugins`).
    #[serde(rename = "pluginsSource", default)]
    plugins_source: Option<String>,
    /// Extra scratch devDependencies (`name` -> semver range).
    #[serde(rename = "extraPackages", default)]
    extra_packages: std::collections::BTreeMap<String, String>,
    /// `legacy` (built-in default) or a repo-native bundler; see `importer::native_build`.
    #[serde(default)]
    bundler: Option<String>,
    #[serde(rename = "bundlerConfig", default)]
    bundler_config: Option<String>,
    /// Config selector when the bundler config exports an array (0-based index) or object (key).
    #[serde(rename = "bundlerConfigIndex", default)]
    bundler_config_index: Option<crate::importer::native_build::ConfigSelect>,
    #[serde(rename = "bundlerArgs", default)]
    bundler_args: Vec<String>,
    /// Class scanner: `tailwind4`, `tailwind3`, `unocss`, `panda`, `none`, or `{ tool, config }`.
    #[serde(rename = "classScanner", default)]
    class_scanner: Option<ClassScannerRaw>,
    #[serde(rename = "bundlerRoot", default)]
    bundler_root: Option<String>,
    /// Global stylesheets (manifest-relative paths or package specifiers like `@fontsource/inter`).
    #[serde(default)]
    styles: Vec<String>,
    #[serde(rename = "pluginFilter", default)]
    plugin_filter: Option<PluginFilterRaw>,
    /// Max JS heap (MB) for the dev server's Node process.
    #[serde(rename = "devServerMemoryMb", default)]
    dev_server_memory_mb: Option<u64>,
}

/// Extract bundle export names referenced in `providers`. See [`Manifest::provider_names`].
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

#[derive(Debug, Deserialize)]
struct TailwindRaw {
    #[serde(default)]
    build: Option<TailwindBuildRaw>,
    /// Captured as opaque YAML so `serde_ignored` does not flag `tailwind.render:`.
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
    /// Content globs (kept as strings because `**` cannot be canonicalised).
    #[serde(default)]
    content: Vec<String>,
}

#[cfg(test)]
mod unknown_key_tests {
    use super::*;

    /// Flattened nested keys should suggest the real nested spelling rather than
    /// a bare "unknown key" warning.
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

    #[test]
    fn unrelated_keys_get_no_suggestion() {
        assert_eq!(suggest_known_key("bananas"), None);
        assert_eq!(suggest_known_key("myCustomThing"), None);
    }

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

    #[test]
    fn misplaced_keys_name_the_place_they_belong() {
        assert_eq!(misplaced_key("build.defines"), Some("defines"));
        assert_eq!(misplaced_key("build.scope"), Some("scope"));
        assert_eq!(misplaced_key("build.installCommand"), Some("install.installCommand"));
        assert_eq!(misplaced_key("install.entrySource"), Some("build.entrySource"));
        assert_eq!(misplaced_key("defines"), None);
        assert_eq!(misplaced_key("build.entrySource"), None);
        assert_eq!(misplaced_key("bananas"), None);
        assert_eq!(misplaced_key("build.bananas"), None);
    }

    #[test]
    fn a_leaf_two_known_keys_share_is_ambiguous() {
        assert_eq!(misplaced_key("config"), None);
        assert_eq!(misplaced_key("tailwind.config"), Some("tailwind.build.config"));
        assert_eq!(misplaced_key("unocss.config"), Some("unocss.build.config"));
    }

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

    #[test]
    fn server_owned_keys_are_never_misplaced() {
        let none = serde_yaml::Value::Null;
        assert_eq!(first_misplaced_key(&none, &["components[0].source".to_string()]), None);
        assert_eq!(first_misplaced_key(&none, &["providers[0].name".to_string()]), None);
    }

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

    /// Deserialised directly because corpus repos are not checked out here.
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
        assert!(with_inline_source >= 10, "only {with_inline_source} inline sources exercised");
    }

    #[test]
    fn option_segments_are_stripped_from_ignored_paths() {
        assert_eq!(normalise_ignored_path("build.?.defines"), "build.defines");
        assert_eq!(normalise_ignored_path("tailwindMode"), "tailwindMode");
    }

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
        assert!(m.tailwind_build.is_none());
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
        assert!(m.install.install_cwd.is_none());
        assert_eq!(m.aliases.len(), 1);
        assert_eq!(m.aliases[0].name, "@");
        assert!(matches!(&m.aliases[0].target, crate::importer::bundler::AliasTarget::Path(p) if p == "./src"));
        assert_eq!(m.resolve_conditions, vec!["code", "source"]);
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
        assert_eq!(m.bundle_inputs().vue_version.as_deref(), Some("3.5.13"));
    }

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
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("entry.ts"), "").unwrap();
        let bad = write_manifest(
            tmp.path(),
            "build:\n  entry: ./entry.ts\n  framework: vue\n\
             defines:\n  - key: __APP_VERSION__\n    value: 0.0.0\n",
        );
        let err = load_manifest(&bad).unwrap_err();
        assert!(matches!(err, ManifestError::BadDefineValue { .. }), "{err}");
        assert!(err.to_string().contains("'\"0.0.0\"'"), "{err}");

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

        assert!(yaml.contains(IMPORT_SEED_PREAMBLE_MARKERS[0]));
        assert!(!yaml.contains("bundler"), "the built-in bundler writes no build.bundler");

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

        let row = strip_ci_only_blocks(&yaml);
        assert!(row.contains("name:"));
        assert!(row.contains("scope:"));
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
        assert!(tw.content[0].contains("packages/ui/src/**/*.tsx"));
        assert!(Path::new(&tw.content[0]).is_absolute(), "{}", tw.content[0]);
        assert_eq!(tw.content[1], "/absolute/path/**/*.tsx");
    }

    #[test]
    fn tailwind_render_alongside_build_is_tolerated() {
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

        let (_t2, bad) = mk("  extraPackages:\n    unplugin-icons: \"\"\n");
        assert!(
            matches!(bad, Err(ManifestError::BadExtraPackage { .. })),
            "an empty version range must be rejected at parse time"
        );

        let (_t3, none) = mk("");
        assert!(none.unwrap().build.extra_packages.is_empty());
    }

    #[test]
    fn rejects_the_kind_live_spelling_of_the_source_block() {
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
        assert!(!strip_ci_only_blocks(&m.yaml).contains("pluginsSource"));
    }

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
        let yaml = "name: Acme UI\n\nsource:\n  live: true\n\nstyleCache:\n  kind: emotion\n\nstylesheets: []\nglobalCss: \"\"\n\ntokens:\n  colors: {}\n\nfallbackProps:\n  - name: children\n    type: expression\n    label: Content\n\nscope:\n  - Button\n\ncomponents:\n  - label: Button\n    tagName: Button\n    category: Buttons\n    snippet: \"<Button/>\"\n    props: []\n\nbuild:\n  framework: react\n  entry: ./src/index.ts\n\ninstall:\n  packageManager: pnpm\n\ntailwind:\n  build:\n    mode: v4\n    globalsCss:\n      - ./src/g.css\n\ncssEngine: emotion\n\naliases:\n  - name: \"@\"\n    path: ./src\n\nscssShared: ./src/_shared.scss\n\ndefines:\n  - key: FOO\n    value: \"1\"\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("build:"), "got {stripped}");
        assert!(!stripped.contains("install:"), "got {stripped}");
        assert!(!stripped.contains("tailwind:"), "got {stripped}");
        assert!(!stripped.contains("cssEngine:"), "got {stripped}");
        assert!(!stripped.contains("aliases:"), "got {stripped}");
        assert!(!stripped.contains("scssShared:"), "got {stripped}");
        assert!(!stripped.contains("defines:"), "got {stripped}");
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
        let yaml = "name: Foo\n# Hand-authored note mentioning `statecraft eject` above install\ninstall:\n  installCommand: pnpm install\nscope: []\n";
        let stripped = strip_ci_only_blocks(yaml);
        assert!(!stripped.contains("installCommand"));
        assert!(stripped.contains("Hand-authored note mentioning"));
        assert!(stripped.contains("scope:"));
    }

    #[test]
    fn entry_path_is_relative_to_manifest_dir() {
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
