//! Drive a Vite library-mode build against the user's component tree.
//!
//! Design choice: we place the scratch dir inside the user's repo
//! (`.statecraft-import-scratch/<ts>/`) rather than under `~/.statecraft`.
//! Two benefits:
//!   - Node's upward `node_modules` resolution finds the user's installed
//!     deps without us having to symlink or junction (painful on Windows).
//!   - Relative imports from the synthesised `bundle-entry.tsx` point
//!     straight into the user's source without copying files. We write one
//!     entry file + a vite config + a postcss config.
//!
//! The scratch dir is gitignored via a `.gitignore` we drop alongside; it
//! gets removed on successful build (kept on failure so the user can
//! inspect the log). Output blobs live in `<scratch>/dist/`.
//!
//! What we spawn: `npx --no-install vite build -c <scratch>/vite.config.mjs`
//! from the repo root. `--no-install` fails fast if the user doesn't have
//! `vite` installed, which gives a clean error message instead of waiting
//! through a silent install.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use tokio::process::Command;
use tokio::sync::Mutex;

use super::build_errors;
use super::utility_surface;
use super::BuildWarning;
use super::ImportError;
use crate::live_source::js_lex;
use crate::process_registry::{
    output_grouped, output_grouped_with_timeout, BuildProcessRegistry,
};


mod css_warnings;
mod install;
mod legacy_vite;
mod scratch;

pub use css_warnings::{
    debug_applied_class_tokens, debug_class_coverage, scan_css_warnings,
    scan_dropped_css_imports_for_test, scan_external_default_imports,
    scan_manifest_aware_warnings, scan_missing_font_faces, scan_missing_icon_source,
};
pub use install::{
    corepack_missing_error, declared_package_manager, install_command_for, install_will_run,
    package_manager_missing_error, probe_node_version, registry_env, registry_flags,
    registry_support_warnings, resolve_toolchain, InstallOverrides, PackageManager, ToolchainInfo,
    COREPACK_MISSING_TITLE, FOLDER_SETUP_NEEDED_TITLE, INSTALL_DONE_MARKER,
    PACKAGE_MANAGER_MISSING_FIX, PACKAGE_MANAGER_MISSING_TITLE,
};
#[allow(unused_imports)]
pub(crate) use install::{
    error_lines_excerpt, node_problem_error, read_package_manager_field, shared_toolchain_root,
    statecraft_npm, ToolchainHome,
};
pub(super) use install::{
    install_phase, stop_if_folder_needs_setup, workspace_build_phase,
};
pub use legacy_vite::{
    existing_tailwind_config, existing_tailwind_globals, TailwindMode,
    TAILWIND_CONFIG_CONVENTIONS, TAILWIND_GLOBALS_CSS_CONVENTIONS,
};
pub use scratch::{
    bundler_cache_dir, create_build_folder, install_folder, kept_live_build_dir, lock_live_build,
    move_live_build_out_of_repo, remove_empty_scratch, resolve_install_cwd, scratch_dir_for,
    CI_SCRATCH_DIR, DEV_SERVER_FOLDER, LIVE_SCRATCH_DIR,
};
pub(crate) use scratch::{
    build_repo_write_warning, dev_server_repo_write_warning, RepoWriteProbe,
};
pub(super) use scratch::{ensure_local_scratch_dir, error_excerpt};

#[allow(unused_imports)]
use css_warnings::*;
#[allow(unused_imports)]
use install::*;
#[allow(unused_imports)]
use legacy_vite::*;
#[allow(unused_imports)]
use scratch::*;

/// One emitted file from the design-system build's `dist/` tree. For a
/// single-file design system this is just `bundle.js` (+ optionally
/// `bundle.css`); for a code-split design system (one whose components
/// lazy-import or spawn a Web Worker, e.g. a Shiki/Monaco code block) it
/// also includes the worker chunk and every split chunk under `assets/`.
#[derive(Debug, Clone)]
pub struct BundleAsset {
    /// Forward-slash path relative to `dist/`, e.g. `bundle.js`,
    /// `bundle.css`, `assets/shiki.worker-DWT1L777.js`.
    pub relative_path: String,
    pub bytes: Vec<u8>,
    /// HTTP `Content-Type` inferred from the extension, sent when the
    /// asset is uploaded and served back by the `/api/ds-assets/` route.
    pub content_type: String,
}

#[derive(Debug, Clone)]
pub struct BundleArtifacts {
    /// The entry bundle (`dist/bundle.js`). Kept as a dedicated field so the
    /// single-file publish/scan paths (export extraction, hashing, sentinel
    /// checks) read it directly without scanning `assets`.
    pub js_bytes: Vec<u8>,
    /// `dist/bundle.css` if the build emitted non-empty CSS.
    pub css_bytes: Option<Vec<u8>>,
    /// The complete `dist/` tree, including `bundle.js` and `bundle.css`.
    /// Used by the multi-asset upload path; for a single-file build this
    /// holds just the entry (+ css) and `is_multi_asset()` is false.
    pub assets: Vec<BundleAsset>,
    /// Relative path of the entry within `assets` (always `bundle.js`).
    pub entry_path: String,
    pub scratch_dir: PathBuf,
    pub build_log: PathBuf,
    /// Non-fatal findings about the artifact (issue #256). Empty on a clean
    /// build. Every caller of this function forwards them: `run_ci_publish`
    /// into the status JSON's `warnings` array (and from there into the
    /// DS-import agent's `try_build` result), `run_live_build` into the row's
    /// `status.warnings` and so into `_status.md`.
    pub warnings: Vec<BuildWarning>,
    /// Absolute paths in the repo that the build's own process wrote, as the
    /// build driver reported them. The folder watcher ignores changes to
    /// them, so they do not start another build.
    pub repo_writes: Vec<PathBuf>,
}

/// An export of the bundle that comes from an installed npm package, as the
/// build driver records it in `<scratch>/package-exports.json`. The editor
/// does not offer to edit such a component, because its source is not in the
/// repository.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PackageExport {
    pub name: String,
    pub package: String,
}

/// The exports the build driver recorded as coming from an installed
/// package. Empty when the bundler wrote no record.
pub fn read_package_exports(scratch: &std::path::Path) -> Vec<PackageExport> {
    let Ok(text) = std::fs::read_to_string(scratch.join("package-exports.json")) else {
        return Vec::new();
    };
    let Ok(map) = serde_json::from_str::<std::collections::BTreeMap<String, String>>(&text) else {
        return Vec::new();
    };
    map.into_iter()
        .filter(|(name, package)| !name.is_empty() && !package.is_empty())
        .map(|(name, package)| PackageExport { name, package })
        .collect()
}

impl BundleArtifacts {
    /// True when the build emitted code-split chunks or a worker beyond the
    /// entry + css (i.e. anything under `assets/`). Drives the choice between
    /// the legacy single-blob publish path and the multi-asset path.
    pub fn is_multi_asset(&self) -> bool {
        self.assets
            .iter()
            .any(|a| a.relative_path != self.entry_path && a.relative_path != "bundle.css")
    }

    /// Total bytes across every emitted asset, the figure enforced against
    /// the multi-asset total-size cap.
    pub fn total_bytes(&self) -> usize {
        self.assets.iter().map(|a| a.bytes.len()).sum()
    }

    /// Stable content hash over the whole asset set (sorted by path, then
    /// path + bytes hashed in order). Used as the multi-asset bundle's
    /// capability + cache key in the `/api/ds-assets/<id>/<hash>/` URL: it
    /// changes iff any asset's path or content changes, so an `immutable`
    /// cache header is safe.
    pub fn content_hash(&self) -> String {
        use sha2::{Digest, Sha256};
        let mut ordered: Vec<&BundleAsset> = self.assets.iter().collect();
        ordered.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        let mut hasher = Sha256::new();
        for a in ordered {
            hasher.update(a.relative_path.as_bytes());
            hasher.update([0u8]);
            hasher.update(&a.bytes);
            hasher.update([0u8]);
        }
        format!("{:x}", hasher.finalize())
    }
}

/// Infer a conservative HTTP `Content-Type` for an emitted asset from its
/// path extension. Anything unrecognised falls back to a generic binary type
/// (the asset is still served verbatim; only the header differs).
fn infer_asset_content_type(relative_path: &str) -> String {
    let ext = relative_path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let ty = match ext.as_str() {
        "js" | "mjs" => "application/javascript",
        "css" => "text/css",
        "json" | "map" => "application/json",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "eot" => "application/vnd.ms-fontobject",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    };
    ty.to_string()
}

/// Recursively collect every file under `dir` into `out` as [`BundleAsset`]s,
/// keying each by its forward-slash path relative to `base` (the `dist/` root).
pub(super) fn collect_bundle_assets(
    dir: &Path,
    base: &Path,
    out: &mut Vec<BundleAsset>,
) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_bundle_assets(&path, base, out)?;
        } else if path.is_file() {
            let rel = path
                .strip_prefix(base)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = fs::read(&path)?;
            let content_type = infer_asset_content_type(&rel);
            out.push(BundleAsset {
                relative_path: rel,
                bytes,
                content_type,
            });
        }
    }
    Ok(())
}



/// Authoring framework for the bundle being built. Drives plugin choice,
/// baseline externals, entry-file synthesis, and components-dir scanning.
/// Statecraft is single-framework per design system. The value is set by
/// the CLI flag (`--framework`) at init / import time and stored in the
/// sidecar (for `kind: live`) or inferred from shape (for `import`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framework {
    React,
    Vue,
}

impl Framework {
    pub fn from_str_or_default(s: Option<&str>) -> Self {
        match s.unwrap_or("react") {
            "vue" => Framework::Vue,
            _ => Framework::React,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Framework::React => "react",
            Framework::Vue => "vue",
        }
    }
}

/// Shared host-peer manifest — single source of truth read by both TypeScript
/// (`src/adapters/hostPeers.ts`) and the Rust daemon (here).
///
/// Path is relative to this source file: `daemon/core/src/importer/` → repo
/// root → `src/adapters/host-peers.json`. Copied into the Docker `cli` stage
/// and guarded by `scripts/check-repo-guards.ts`.
const HOST_PEERS_JSON: &str = include_str!("../../../../src/adapters/host-peers.json");

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostPeersManifest {
    default_vue_version: String,
    peers: HostPeersByFramework,
    externals_without_default_export: Vec<String>,
}

#[derive(Debug, serde::Deserialize)]
struct HostPeersByFramework {
    react: Vec<HostPeerEntry>,
    vue: Vec<HostPeerEntry>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostPeerEntry {
    specifier: String,
    external_spec: Option<String>,
    locked: bool,
    #[serde(default)]
    subpath_entries: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    locked_prefixes: Vec<String>,
}

struct DerivedHostPeers {
    default_vue_version: String,
    react_identity_externals: Vec<String>,
    vue_identity_externals: Vec<String>,
    react_dropped_externals: Vec<String>,
    locked_peer_specifiers: Vec<String>,
    locked_peer_prefixes: Vec<String>,
    externals_without_default_export: Vec<String>,
}

/// Mirror of `lockedImportmapKeys` in `src/adapters/hostPeers.ts`: a locked
/// entry contributes its own specifier, every non-prefix subpath key not
/// already covered by its own `lockedPrefixes`, and every `lockedPrefixes`
/// entry (plus any trailing-slash subpath key).
fn locked_keys_for_entries(entries: &[HostPeerEntry]) -> (BTreeSet<String>, Vec<String>) {
    let mut exact = BTreeSet::new();
    let mut prefixes = Vec::new();
    for entry in entries {
        if !entry.locked {
            continue;
        }
        exact.insert(entry.specifier.clone());
        for key in entry.subpath_entries.keys() {
            if key.ends_with('/') {
                prefixes.push(key.clone());
            } else if !entry.locked_prefixes.iter().any(|p| key.starts_with(p.as_str())) {
                exact.insert(key.clone());
            }
        }
        prefixes.extend(entry.locked_prefixes.iter().cloned());
    }
    (exact, prefixes)
}

/// Mirror of `liveBaselineExternals` in `src/adapters/hostPeers.ts` (issue #280):
/// externalised specifiers that resolve to a locked importmap key (exact or
/// prefix). `react/jsx-runtime` is an unlocked row that resolves through the
/// locked `react/` prefix, so it stays in the identity set.
fn live_baseline_for_entries(entries: &[HostPeerEntry]) -> Vec<String> {
    let (exact, prefixes) = locked_keys_for_entries(entries);
    entries
        .iter()
        .filter_map(|e| e.external_spec.as_ref())
        .filter(|spec| {
            exact.contains(spec.as_str())
                || prefixes.iter().any(|p| spec.starts_with(p.as_str()))
        })
        .cloned()
        .collect()
}

/// Mirror of `droppedLiveExternals` in `src/adapters/hostPeers.ts`: the
/// complement of `live_baseline_for_entries` within `external_spec`, kept so
/// `build_errors` can explain why a previously host-supplied package stopped
/// resolving on a `kind: live` build.
fn dropped_live_for_entries(entries: &[HostPeerEntry], identity: &[String]) -> Vec<String> {
    let id_set: BTreeSet<&str> = identity.iter().map(String::as_str).collect();
    entries
        .iter()
        .filter_map(|e| e.external_spec.as_ref())
        .filter(|spec| !id_set.contains(spec.as_str()))
        .cloned()
        .collect()
}

fn host_peers() -> &'static DerivedHostPeers {
    static CACHE: OnceLock<DerivedHostPeers> = OnceLock::new();
    CACHE.get_or_init(|| {
        let manifest: HostPeersManifest = serde_json::from_str(HOST_PEERS_JSON)
            .expect("src/adapters/host-peers.json must be valid JSON");

        let react_identity_externals = live_baseline_for_entries(&manifest.peers.react);
        let vue_identity_externals = live_baseline_for_entries(&manifest.peers.vue);
        let react_dropped_externals =
            dropped_live_for_entries(&manifest.peers.react, &react_identity_externals);

        let (react_exact, react_prefixes) = locked_keys_for_entries(&manifest.peers.react);
        let (vue_exact, vue_prefixes) = locked_keys_for_entries(&manifest.peers.vue);

        let mut locked_exact = BTreeSet::new();
        locked_exact.extend(react_exact);
        locked_exact.extend(vue_exact);

        let mut locked_prefixes = BTreeSet::new();
        locked_prefixes.extend(react_prefixes);
        locked_prefixes.extend(vue_prefixes);

        DerivedHostPeers {
            default_vue_version: manifest.default_vue_version,
            react_identity_externals,
            vue_identity_externals,
            react_dropped_externals,
            locked_peer_specifiers: locked_exact.into_iter().collect(),
            locked_peer_prefixes: locked_prefixes.into_iter().collect(),
            externals_without_default_export: manifest.externals_without_default_export,
        }
    })
}

/// Externalised for a `kind: npm` bundle, inlined for a `kind: live` one — the
/// complement of React's identity externals within `HOST_PEERS.react`'s
/// `externalSpec` set (issue #280). Derived from `src/adapters/host-peers.json`.
pub fn react_dropped_externals() -> &'static [String] {
    &host_peers().react_dropped_externals
}

/// Whether `specifier` names a host pin that must stay a singleton with the
/// host. The union across both frameworks is deliberate — one manifest schema
/// serves React and Vue, and nothing legitimate wants to repoint the other
/// framework's runtime. Derived from `src/adapters/host-peers.json`.
pub fn is_locked_peer_specifier(specifier: &str) -> bool {
    let peers = host_peers();
    peers.locked_peer_specifiers.iter().any(|s| s == specifier)
        || peers
            .locked_peer_prefixes
            .iter()
            .any(|prefix| specifier.starts_with(prefix.as_str()))
}

/// Externalised specifiers whose importmap pin exports no `default` (issue #262).
/// Loaded from `src/adapters/host-peers.json`.
fn externals_without_default_export() -> &'static [String] {
    &host_peers().externals_without_default_export
}

/// Default Vue 3 version for the scratch SFC compiler (`@vue/compiler-sfc`)
/// and the in-iframe runtime (issue #177). Loaded from
/// `src/adapters/host-peers.json`; a per-DS `vueVersion` overrides both.
pub fn default_vue_version() -> &'static str {
    &host_peers().default_vue_version
}

fn identity_externals(framework: Framework) -> &'static [String] {
    let peers = host_peers();
    match framework {
        Framework::React => &peers.react_identity_externals,
        Framework::Vue => &peers.vue_identity_externals,
    }
}

/// Specifiers that must be marked `external` when the importer builds a
/// user's design-system bundle. `user_peers` appends any design-system-
/// declared peers (Mechanism 2) so the bundle emits bare imports for them
/// and the host's peer importmap resolves them at render time. Without
/// this, the bundler would inline a private copy and the runtime
/// importmap entry would never fire.
///
/// Since issue #280 the built-in half is the IDENTITY set only, so a
/// `kind: live` bundle keeps the repo's own `styled-components` / Emotion /
/// `clsx` rather than resolving ours. A design system that does want another
/// version — or a package the canvas does not pin at all — declares it in
/// `peers:` and it is appended here, unchanged.
///
/// Ordering: identity first, then user peers in declaration order. Duplicates
/// are collapsed (identity wins, which matches the precedence the browser
/// gives to a locked host importmap entry — and every remaining built-in
/// entry IS locked, or resolves through a locked prefix, so a `peers:` entry
/// colliding with one was already refused at parse time).
pub fn default_externals(framework: Framework, user_peers: &[String]) -> Vec<String> {
    let mut out: Vec<String> = identity_externals(framework).to_vec();
    for p in user_peers {
        if !out.iter().any(|existing| existing == p) {
            out.push(p.clone());
        }
    }
    out
}

/// Inputs the daemon hands to [`build_live_bundle`] each time the watcher
/// fires for a `kind: live` slug. Paths must be absolute and canonical.
pub struct LiveBundleSpec<'a> {
    pub repo_root: &'a Path,
    /// Persistent scratch dir for this slug. Created on first call and
    /// reused on every subsequent build so npm install only runs once.
    pub scratch: PathBuf,
    /// Absolute path to the engineer's bundle entry file (the barrel).
    pub entry_abs: PathBuf,
    /// Inline entry module source (`build.entrySource`). When set, the barrel
    /// is synthesised into the scratch and `entry_abs` is ignored, so a repo
    /// with no component barrel of its own can still be described entirely
    /// by its manifest.
    pub entry_source: Option<String>,
    /// Optional provider wrapper module. Re-exported as the bundle's named
    /// `frameComponent` export — picked up by `extractFrameComponent` in the
    /// resolver (React) or wrapped around the user template by the
    /// in-iframe Vue runtime (Vue).
    pub frame_abs: Option<PathBuf>,
    /// Optional inline frame wrapper source, an alternative to
    /// `frame_abs` for when no suitable wrapper file exists in the repo.
    /// The bundler writes it into the scratch dir as `import-frame.<ext>`
    /// (extension from `frame_language` / `framework`), rewrites its
    /// repo-relative imports to scratch-relative, and re-exports its
    /// default as `frameComponent`, identical downstream to `frame_abs`.
    /// Mutually exclusive with `frame_abs`; only the CI publish path
    /// (`statecraft publish` reading `build.frameSource`) ever sets it.
    pub frame_source: Option<String>,
    /// Language tag for `frame_source` (`tsx` / `jsx` / `vue`), choosing
    /// the scratch frame file's extension. `None` falls back to the
    /// `framework` default (React → `tsx`, Vue → `vue`).
    pub frame_language: Option<String>,
    /// Optional Vue app-install hook module. Re-exported as the bundle's
    /// named `installFrame` export and called with the frame's `app`
    /// before it mounts, on the canvas and in the agent render harness
    /// alike. It carries a library that installs as a plugin
    /// (Vuetify's `createVuetify()`, PrimeVue, vue-i18n) rather than as a
    /// wrapper component, since `frame_abs` cannot call `app.use()`.
    pub frame_install_abs: Option<PathBuf>,
    /// Optional inline app-install hook source, an alternative to
    /// `frame_install_abs`, mirroring `frame_source`. Written into the
    /// scratch dir as `import-frame-install.ts` with its repo-relative
    /// imports rewritten. Mutually exclusive with `frame_install_abs`.
    pub frame_install_source: Option<String>,
    /// Optional path to a module whose default export is an array of Vite
    /// plugins, spread into the generated config after the framework plugin.
    ///
    /// The escape hatch for a transform the repo's own build applies and ours
    /// does not. We emit our own Vite config and never read theirs, so every
    /// identifier their plugins would have injected is a free variable in our
    /// bundle: the build goes green and the bundle throws `X is not defined`
    /// at evaluation. A table of library names we know how to wire would be
    /// wrong the moment a library ships something not in it.
    pub plugins_abs: Option<PathBuf>,
    /// Optional inline plugin-array source, mirroring `frame_source`. Written
    /// into the scratch as `statecraft.plugins.mjs` with its repo-relative
    /// imports rewritten. Mutually exclusive with `plugins_abs`.
    pub plugins_source: Option<String>,
    /// Extra npm packages installed into the build scratch, as name → semver
    /// range (manifest `build.extraPackages`).
    ///
    /// `pluginsSource` and `frameInstallSource` are modules we write into the
    /// scratch, so their bare imports resolve from the scratch's own
    /// `node_modules`, and under pnpm's strict layout a package is resolvable
    /// only if something depends on it directly. A Nuxt app gets
    /// `unplugin-vue-components` transitively through `@nuxt/kit`, so an author
    /// copying Nuxt's own component auto-registration into `pluginsSource` hits
    /// `ERR_MODULE_NOT_FOUND` for a package that is plainly there on disk. The
    /// same shape blocks a `frameInstallSource` that wants `vue-i18n` in a
    /// workspace whose UI package depends on an internal i18n wrapper instead.
    ///
    /// The alternative, telling the author to `pnpm add` it, writes to their
    /// `package.json`, which the manifest exists to avoid.
    pub extra_packages: std::collections::BTreeMap<String, String>,
    /// User-declared peers (Mechanism 2). Threaded into the externals
    /// list so the bundler emits bare imports the host importmap can
    /// catch instead of inlining a private copy.
    pub user_peers: &'a [String],
    /// Authoring framework — drives the Vite plugin choice
    /// (`@vitejs/plugin-react` vs `@vitejs/plugin-vue`), the externals
    /// baseline (React vs Vue), and the synthesised entry filename
    /// (`.tsx` vs `.ts`). The build loop reads this from the sidecar entry
    /// (`SidecarEntry::framework_or_default()`).
    pub framework: Framework,
    /// Optional Vue version override (manifest `vueVersion` / `--vue-version`).
    /// `None` (the common case) falls back to [`DEFAULT_VUE_VERSION`]. Drives
    /// the exact `@vue/compiler-sfc` pin in the scratch toolchain (matching the
    /// in-iframe runtime). Ignored for React. Pinning exact (not `^3.5.0`)
    /// keeps the install off freshly-published patches whose lockstep
    /// `@vue/compiler-*` siblings haven't propagated yet (#177).
    pub vue_version: Option<String>,
    /// User-supplied install configuration captured at `import` time and
    /// persisted in the sidecar. Default (all `None` / `false`) = today's
    /// behaviour: install runs at repo root with the package manager named
    /// in package.json. See [`InstallOverrides`] for the override semantics.
    pub install: InstallOverrides,
    /// Repo-relative path(s) to SCSS files whose contents are prepended,
    /// in order, to every `<style lang="scss">` block during bundling
    /// (Vite `css.preprocessorOptions.scss.additionalData`). Resolved
    /// absolutely against `repo_root` before being threaded into the
    /// synthesised vite.config.mjs. Empty when unset.
    pub scss_shared: Vec<String>,
    /// Repo-relative directories added to Sass's load path, so a shared
    /// file's own bare `@use 'abstracts/x'` resolves. Empty when unset.
    pub scss_load_paths: Vec<String>,
    /// Vite `resolve.alias` entries — bare-import name → repo-relative
    /// directory or file. Resolved absolutely at build time. Empty by
    /// default; co-exists with `vite-tsconfig-paths`.
    pub aliases: Vec<BundleAlias>,
    /// Extra Vite `resolve.conditions` entries to honor when reading
    /// package.json `exports` maps (e.g. Storybook's `code` condition).
    /// Vite merges these with its built-in defaults at config-resolve
    /// time, so callers only list the additional conditions their
    /// dependencies require. Empty by default.
    pub resolve_conditions: Vec<String>,
    /// Tailwind authoring mode picked at `import` time and persisted in
    /// the sidecar — drives the scratch `package.json` devDeps,
    /// `postcss.config.js` emission, and `vite.config.mjs` plugin chain.
    /// Defaults to `TailwindMode::None` for sidecars written before this
    /// field shipped. Replaces the previous `probe_local_tailwind`
    /// heuristic which silently mis-classified monorepo layouts.
    pub tailwind_mode: TailwindMode,
    /// Repo-relative paths to globals CSS file(s) the synthesised
    /// scratch index.css should `@import` (v4) or read for `@tailwind`
    /// statements (v3). Resolved absolutely against `repo_root` inside
    /// the build path. Empty when `tailwind_mode == TailwindMode::None`.
    pub tailwind_globals_css: Vec<String>,
    /// Repo-relative path to the user's `tailwind.config.*` file —
    /// embedded in the scratch `postcss.config.js` when `tailwind_mode ==
    /// TailwindMode::V3`. `None` for v4 / none.
    pub tailwind_config: Option<String>,
    /// Optional glob patterns appended to the user's Tailwind `content:`
    /// array. When non-empty (and `tailwind_mode == V3`), the bundler
    /// writes a wrapper config in the scratch that uses the user's
    /// config as a preset and adds these patterns; postcss then points
    /// at the wrapper. Empty means "use the user's config as-is".
    /// Resolved-to-absolute strings (globs aren't canonicalisable so
    /// no PathBuf form).
    ///
    /// Exists to handle monorepo shared-preset configs where the
    /// user's `content:` paths resolve against the preset's own dir
    /// (= empty tree) and Tailwind purges every utility class. The
    /// DS-import agent inspects the user's config + repo structure and
    /// proposes patterns here; the bundler honours them verbatim. No
    /// auto-detection on the daemon side ("ask, don't detect").
    pub tailwind_content: Vec<String>,
    /// Optional build-time CSS-in-JS engine spec (vanilla-extract,
    /// linaria, pigment-css, stylex, compiled, macaron, panda). When
    /// `Some`, the bundler wires its npm devDeps + vite/babel/postcss
    /// plugins + (panda only) pre-build codegen subprocess into the
    /// scratch toolchain. `None` is the default — no engine.
    pub css_engine: Option<&'a crate::importer::css_engines::CssEngineSpec>,
    /// `styleCache.kind` names a runtime CSS-in-JS library, so a bundle with
    /// no CSS file is expected.
    pub runtime_style_cache: bool,
    /// Repo-relative path to `panda.config.*`. Required when
    /// `css_engine == Some(panda)`; ignored otherwise. The bundler
    /// canonicalises this against `repo_root` before passing
    /// `--config <abs>` to the `panda codegen` subprocess.
    pub panda_config: Option<String>,
    /// User-declared extra `import '<path>';` lines to prepend to the
    /// scratch's `bundle-entry.tsx` alongside the CSS engine's
    /// registry-default `entry_imports`. Each entry is a raw module
    /// specifier — relative paths (`./styles/index.css`) or virtual
    /// modules (`virtual:foo.css`) both work. Used for two reasons:
    ///
    ///   1. **Engines whose CSS path is user-defined** — Panda's
    ///      `@layer` directives live in a user-authored CSS file
    ///      (typically `src/styles/index.css`) and there's no fixed
    ///      default. The CLI prompt makes this field required when
    ///      `cssEngine: panda`.
    ///   2. **Augmenting registry defaults** — users with non-default
    ///      setups (custom StyleX virtual-module name, extra resets,
    ///      additional globals) can add to the engine's defaults.
    ///
    /// Append-by-default semantics: this list is appended after the
    /// engine's `entry_imports` defaults unless
    /// `css_engine_imports_replace_defaults` is set.
    pub css_engine_imports: Vec<String>,
    /// When `true`, the engine's registry-default `entry_imports` are
    /// skipped and only `css_engine_imports` is prepended to the
    /// scratch entry. Escape hatch for non-standard setups (a
    /// remapped StyleX virtual module, a Panda config with a custom
    /// `outdir`, etc.). Defaults to `false` — defaults are required
    /// in the typical case (the engine's plugin can't emit CSS
    /// without them).
    pub css_engine_imports_replace_defaults: bool,
    /// UnoCSS build-time configuration. `None` when the manifest /
    /// sidecar has no `unocss.build:` block (the common case for
    /// repos that don't use UnoCSS). When `Some`, the bundler adds
    /// `unocss` to scratch devDeps, wires the `Unocss()` plugin into
    /// `vite.config.mjs` (before `react()`), prepends
    /// `import 'virtual:uno.css'` to the entry, and pulls in any
    /// `globals_css` files. Lives as a peer of `css_engine` rather
    /// than under it because UnoCSS is config-heavy enough
    /// (presets, theme tokens, transformers) to warrant a dedicated
    /// shape — mirrors how Tailwind has its own `tailwind.build:`
    /// block rather than riding a flat `cssEngine: tailwind`.
    pub unocss_build: Option<UnocssBuildSpec>,
    /// Class names to safelist for UnoCSS on top of the shared utility
    /// surface: the manifest's `unocss.build.safelist:` plus icon classes
    /// harvested from `components[].snippet`. See `utility_surface`.
    pub unocss_extra_safelist: Vec<String>,
    /// Vite `define:` entries — engineer-supplied build-time global
    /// substitutions. Each `(key, json_encoded_value)` is rendered
    /// verbatim into the synthesised `vite.config.mjs`'s `define:`
    /// block. The bundler doesn't parse `value` — the engineer is
    /// responsible for its JSON shape (a string literal already
    /// includes its own quotes, an object literal is a JSON object
    /// literal, etc.). Required by repos that read build-time globals
    /// at module init — Affine's `BUILD_CONFIG` (round-7 trial)
    /// otherwise throws `BUILD_CONFIG is not defined` on canvas-side
    /// dynamic import.
    pub defines: &'a [(String, String)],
    /// Emit source maps alongside the bundle (Vite `build.sourcemap`).
    ///
    /// True only on the `publish --build-only --emit-bundle` path, which is
    /// how the DS-import worker gets a bundle onto disk for its headless
    /// render harness. A bundle that throws while its module graph evaluates
    /// otherwise reports `<anonymous>:1:x` and nothing else (issue #257,
    /// where the offending call was three imports away from any component
    /// named in the manifest). With maps the harness can say
    /// `src/common/composables/useDevice.ts:4`.
    ///
    /// False everywhere a bundle is published: maps would ride along as
    /// `bundleAssets` (`collect_bundle_assets` walks all of `dist/`) and
    /// change the published bytes for no one's benefit.
    pub sourcemap: bool,
    /// Build with the repo's own bundler instead (`build.bundler`). `None`
    /// keeps the built-in bundler.
    pub native: Option<super::native_build::NativeBuildOptions>,
}

/// Where an alias points. Modelled as an enum rather than two `Option`s
/// deliberately: the post-`workspaceBuildCommand` existence re-check does
/// `repo_root.join(&path)`, and with an empty string that resolves to
/// `repo_root`, which exists, so an inline alias would pass a check meant
/// to be protecting it. The enum turns every consumer into a compile error
/// instead.
#[derive(Debug, Clone)]
pub enum AliasTarget {
    /// Repo-relative path. The bundler resolves it against `repo_root`.
    Path(String),
    /// Inline module source from `aliases[].source`, written into the
    /// scratch and resolved against `__dirname` rather than `repo_root` —
    /// the only thing in the generated config anchored that way.
    Source(String),
}

/// One Vite alias entry passed to [`build_live_bundle`]. Mirrors
/// [`crate::live_source::init::AliasEntry`] but lives here so the bundler
/// crate doesn't depend on init-side types.
#[derive(Debug, Clone)]
pub struct BundleAlias {
    pub name: String,
    pub target: AliasTarget,
    /// Position in the manifest's `aliases:` list. Part of the scratch
    /// filename, so two names that slug identically (`@` and `#` both
    /// reduce to nothing) can't collide.
    pub index: usize,
}

impl BundleAlias {
    /// Filesystem-safe scratch filename for an inline alias, `None` for a
    /// path alias. Deterministic — the scratch snapshot verifier compares
    /// file contents, so this must not vary between builds of one config.
    pub fn scratch_filename_if_inline(&self) -> Option<String> {
        match self.target {
            AliasTarget::Source(_) => Some(format!(
                "statecraft.alias.{}.{}.ts",
                slug_for_alias(&self.name),
                self.index
            )),
            AliasTarget::Path(_) => None,
        }
    }
}

/// Lowercase, collapse anything outside `[a-z0-9_-]` to `-`, trim, cap at
/// 40. Alias names in the wild include `#imports`, `@`, `@scope/name` and
/// `#build/nuxt-icon-client-bundle`, none of which are filename-safe.
fn slug_for_alias(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for c in name.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() || c == '_' {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    trimmed.chars().take(40).collect()
}

/// UnoCSS build-time configuration extracted from the manifest's /
/// sidecar's `unocss.build:` block. Parallel in shape to the Tailwind
/// `tailwind.build:` group (mode + globalsCss + config) but lives here
/// instead of under `cssEngine:` because UnoCSS is config-heavy enough
/// (presets, theme tokens, transformers, attributify mode) to warrant
/// its own block.
#[derive(Debug, Clone, Default)]
pub struct UnocssBuildSpec {
    /// Optional repo-relative path to `uno.config.{ts,js,mjs,cjs}`.
    /// When set, the bundler passes it to UnoCSS's Vite plugin via
    /// `configFile: <abs-path>`. When `None`, UnoCSS falls back to
    /// its built-in resolver (which scans for a conventionally-named
    /// config in the user's repo). Captured via CLI prompt at
    /// `statecraft import` time so we don't filesystem-detect.
    pub config: Option<String>,
    /// Repo-relative paths to globals CSS file(s) the bundler also
    /// `@import`s into the scratch entry alongside `virtual:uno.css`.
    /// Empty when the user has no extra global stylesheets — UnoCSS's
    /// own virtual module is sufficient for most projects.
    pub globals_css: Vec<String>,
    /// Optional list of preset package names — `uno`, `attributify`,
    /// `icons`, `web-fonts`, etc. Each entry becomes an additional
    /// scratch devDep (`@unocss/preset-<name>`). When empty, the
    /// bundler trusts the user's `uno.config.*` to declare its own
    /// presets (or the UnoCSS default-preset bundle). Captured
    /// explicitly so we don't filesystem-walk the user's config.
    pub presets: Vec<String>,
    /// Class names to safelist, from the manifest's `unocss.build.safelist:`
    /// merged with icon classes harvested from `components[].snippet`.
    pub safelist: Vec<String>,
}

impl UnocssBuildSpec {
    /// Whether this block asks us to wire UnoCSS ourselves, as opposed to only
    /// feeding a safelist to an UnoCSS somebody else wired.
    ///
    /// A `safelist:`-only block is the jellyfin shape: the author writes their
    /// own `UnoCSS({ configFile: … })` call in `build.pluginsSource:` — the only
    /// route that can point the plugin at a config inside a workspace package —
    /// and needs a safelist for it. Emitting our own `Unocss()` beside theirs
    /// would put two instances of the plugin in one build. The safelist reaches
    /// either wiring anyway, because it travels through the scanner rather than
    /// through plugin options.
    pub fn wires_the_plugin(&self) -> bool {
        self.config.is_some() || !self.globals_css.is_empty() || !self.presets.is_empty()
    }
}



/// Continuous-build entry point used by `daemon/core/src/live_source/build_loop.rs`.
/// Mirrors [`build_bundle`] but driven by an explicit entry rather than a
/// scanned components dir, and with a warm scratch dir.
/// `p` with every symlink resolved, such as `/tmp/app` to `/private/tmp/app`
/// on macOS. Works for a path that does not exist yet, such as a scratch
/// folder: the longest part that exists is resolved and the rest is added
/// back. A relative path is taken from the current folder. Returns `p`
/// unchanged when no part of it can be resolved.
pub fn real_path(p: &Path) -> PathBuf {
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    loop {
        if let Ok(real) = cursor.canonicalize() {
            return missing.iter().rev().fold(real, |acc, part| acc.join(part));
        }
        match (cursor.file_name().map(|n| n.to_os_string()), cursor.parent()) {
            (Some(name), Some(parent)) => {
                missing.push(name);
                cursor = parent.to_path_buf();
            }
            _ => return p.to_path_buf(),
        }
    }
}

pub async fn build_live_bundle(
    spec: LiveBundleSpec<'_>,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<BundleArtifacts, ImportError> {
    // Imports in the scratch are paths relative to it. With a symlink in one
    // path and not the other, such as `/tmp` and `/private/tmp` on macOS, the
    // relative path climbs through the symlink and Vite, which resolves real
    // paths, finds nothing there. Every path is made real first.
    let repo_root = real_path(spec.repo_root);
    let spec = LiveBundleSpec {
        repo_root: &repo_root,
        scratch: real_path(&spec.scratch),
        entry_abs: real_path(&spec.entry_abs),
        ..spec
    };
    // Clear any prior build's npm export record so switching away from a
    // bundler that writes `package-exports.json` never republishes stale data.
    let _ = std::fs::remove_file(spec.scratch.join("package-exports.json"));
    // Worked out before the build, which may install.
    let install_cwd = resolve_install_cwd(spec.repo_root, spec.install.install_cwd.as_deref()).ok();
    let hint = install_cwd
        .as_deref()
        .and_then(|cwd| packages_not_installed_by_statecraft_hint(cwd, &spec.install));
    let install = spec.install.clone();
    let result = match spec.native.clone() {
        Some(native) if native.bundler != super::native_build::BundlerChoice::Legacy => {
            super::native_build::build(&spec, &native, run_install_scripts, registry).await
        }
        _ => build_legacy_bundle(spec, run_install_scripts, registry).await,
    };
    match (result, install_cwd) {
        (Err(e), Some(cwd)) => Err(with_install_hint(e, hint, &cwd, &install)),
        (other, _) => other,
    }
}

#[cfg(test)]
mod tests;
