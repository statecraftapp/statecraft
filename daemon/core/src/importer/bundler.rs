//! Drive a Vite library-mode build against the user's component tree.
//!
//! The scratch directory lives inside the repo (`.statecraft-import-scratch/<ts>/`,
//! gitignored via a local `.gitignore`) so Node's upward `node_modules` resolution
//! finds installed deps without symlinks/junctions and relative imports from the
//! synthesised entry point straight into user source. It is removed on success and
//! kept on failure for log inspection; outputs land in `<scratch>/dist/`.
//!
//! Invokes `npx --no-install vite build -c <scratch>/vite.config.mjs` from the
//! repo root so missing `vite` fails fast instead of triggering a silent install.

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
#[cfg(test)]
pub(super) use scratch::move_build_files;

#[allow(unused_imports)]
use css_warnings::*;
#[allow(unused_imports)]
use install::*;
#[allow(unused_imports)]
use legacy_vite::*;
#[allow(unused_imports)]
use scratch::*;

/// One emitted file from the design-system build's `dist/` tree (`bundle.js`,
/// optional `bundle.css`, and any code-split chunks or workers under `assets/`).
#[derive(Debug, Clone)]
pub struct BundleAsset {
    /// Forward-slash path relative to `dist/` (e.g. `bundle.js`, `assets/shiki.worker-DWT1L777.js`).
    pub relative_path: String,
    pub bytes: Vec<u8>,
    /// HTTP `Content-Type` inferred from the extension for `/api/ds-assets/`.
    pub content_type: String,
}

#[derive(Debug, Clone)]
pub struct BundleArtifacts {
    /// Entry bundle (`dist/bundle.js`).
    pub js_bytes: Vec<u8>,
    /// `dist/bundle.css` if the build emitted non-empty CSS.
    pub css_bytes: Option<Vec<u8>>,
    /// Complete `dist/` tree, including `bundle.js` and `bundle.css`.
    pub assets: Vec<BundleAsset>,
    /// Relative path of the entry within `assets` (always `bundle.js`).
    pub entry_path: String,
    pub scratch_dir: PathBuf,
    pub build_log: PathBuf,
    /// Non-fatal build warnings forwarded to status JSON and `status.warnings`.
    pub warnings: Vec<BuildWarning>,
    /// Absolute repo paths written by the build process so the watcher can ignore them.
    pub repo_writes: Vec<PathBuf>,
}

/// Bundle export originating from an installed npm package, recorded in
/// `<scratch>/package-exports.json` so the editor does not offer to edit it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PackageExport {
    pub name: String,
    pub package: String,
}

/// Exports recorded by the build driver as coming from installed packages.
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
    /// True when the build emitted chunks or workers beyond `bundle.js` and `bundle.css`.
    pub fn is_multi_asset(&self) -> bool {
        self.assets
            .iter()
            .any(|a| a.relative_path != self.entry_path && a.relative_path != "bundle.css")
    }

    /// Total byte count across all emitted assets.
    pub fn total_bytes(&self) -> usize {
        self.assets.iter().map(|a| a.bytes.len()).sum()
    }

    /// Deterministic SHA-256 hash over sorted asset paths and bytes. Used as
    /// the cache key in `/api/ds-assets/<id>/<hash>/` for immutable caching.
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

/// Infer HTTP `Content-Type` from an asset's file extension, defaulting to
/// `application/octet-stream`.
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

/// Recursively collect files under `dir` as [`BundleAsset`]s keyed by
/// forward-slash path relative to `base`.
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

/// Authoring framework for a design system (single-framework per design system).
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

/// Mirror of `liveBaselineExternals` in `src/adapters/hostPeers.ts`:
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

/// Externalised for `kind: npm`, inlined for `kind: live`: the complement of
/// React's identity externals within `HOST_PEERS.react`'s `externalSpec` set.
/// Derived from `src/adapters/host-peers.json`.
pub fn react_dropped_externals() -> &'static [String] {
    &host_peers().react_dropped_externals
}

/// Whether `specifier` names a host pin that must stay a singleton with the
/// host. Unioned across both frameworks because one manifest schema serves
/// React and Vue. Derived from `src/adapters/host-peers.json`.
pub fn is_locked_peer_specifier(specifier: &str) -> bool {
    let peers = host_peers();
    peers.locked_peer_specifiers.iter().any(|s| s == specifier)
        || peers
            .locked_peer_prefixes
            .iter()
            .any(|prefix| specifier.starts_with(prefix.as_str()))
}

/// Externalised specifiers whose importmap pin exports no `default`.
/// Loaded from `src/adapters/host-peers.json`.
fn externals_without_default_export() -> &'static [String] {
    &host_peers().externals_without_default_export
}

/// Default Vue 3 version for `@vue/compiler-sfc` and the in-iframe runtime.
/// Loaded from `src/adapters/host-peers.json`; a per-DS `vueVersion` overrides both.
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

/// Specifiers marked `external` when building a design-system bundle.
///
/// Built-in externals are the identity set only, so live bundles keep the
/// repo's own styling and utility libraries unless declared in `peers:`.
/// `user_peers` are appended in declaration order with duplicates collapsed.
pub fn default_externals(framework: Framework, user_peers: &[String]) -> Vec<String> {
    let mut out: Vec<String> = identity_externals(framework).to_vec();
    for p in user_peers {
        if !out.iter().any(|existing| existing == p) {
            out.push(p.clone());
        }
    }
    out
}

/// Inputs passed to [`build_live_bundle`] for a `kind: live` slug. Paths must
/// be absolute and canonical.
pub struct LiveBundleSpec<'a> {
    pub repo_root: &'a Path,
    /// Persistent scratch directory for this slug, reused across builds so
    /// toolchain install only runs once.
    pub scratch: PathBuf,
    /// Absolute path to the bundle entry file.
    pub entry_abs: PathBuf,
    /// Inline entry module source (`build.entrySource`). When set, synthesised
    /// into scratch and `entry_abs` is ignored.
    pub entry_source: Option<String>,
    /// Optional provider wrapper module, re-exported as `frameComponent`.
    pub frame_abs: Option<PathBuf>,
    /// Optional inline frame wrapper source (`build.frameSource`), mutually
    /// exclusive with `frame_abs`. Written to scratch as `import-frame.<ext>`
    /// with repo-relative imports rewritten.
    pub frame_source: Option<String>,
    /// Language tag for `frame_source` (`tsx` / `jsx` / `vue`). Defaults to
    /// `tsx` for React and `vue` for Vue.
    pub frame_language: Option<String>,
    /// Optional Vue app-install hook module, re-exported as `installFrame` and
    /// called with `app` before mount for plugin libraries (`app.use()`).
    pub frame_install_abs: Option<PathBuf>,
    /// Optional inline app-install hook source, mutually exclusive with
    /// `frame_install_abs`. Written to scratch as `import-frame-install.ts`.
    pub frame_install_source: Option<String>,
    /// Optional module whose default export is an array of Vite plugins, spread
    /// into the generated Vite config after the framework plugin.
    pub plugins_abs: Option<PathBuf>,
    /// Optional inline plugin-array source, mutually exclusive with `plugins_abs`.
    /// Written to scratch as `statecraft.plugins.mjs`.
    pub plugins_source: Option<String>,
    /// Extra npm packages installed into scratch (`build.extraPackages`) for
    /// scratch-synthesised modules that import transitive repo deps under pnpm.
    pub extra_packages: std::collections::BTreeMap<String, String>,
    /// User-declared peers added to Rollup externals so the host importmap
    /// resolves them at render time.
    pub user_peers: &'a [String],
    /// Authoring framework (controls Vite plugin, externals, and entry extension).
    pub framework: Framework,
    /// Optional exact Vue version override for `@vue/compiler-sfc` (pinned exact
    /// so lockstep `@vue/compiler-*` siblings stay aligned). Ignored for React.
    pub vue_version: Option<String>,
    /// Install configuration captured at init time. See [`InstallOverrides`].
    pub install: InstallOverrides,
    /// Repo-relative SCSS files prepended to every `<style lang="scss">` block
    /// via `css.preprocessorOptions.scss.additionalData`.
    pub scss_shared: Vec<String>,
    /// Repo-relative directories added to Sass's load path.
    pub scss_load_paths: Vec<String>,
    /// Vite `resolve.alias` entries. Co-exists with `vite-tsconfig-paths`.
    pub aliases: Vec<BundleAlias>,
    /// Extra Vite `resolve.conditions` entries merged with Vite's defaults.
    pub resolve_conditions: Vec<String>,
    /// Tailwind authoring mode driving scratch devDeps, PostCSS config, and
    /// Vite plugins.
    pub tailwind_mode: TailwindMode,
    /// Repo-relative globals CSS paths imported (v4) or inlined (v3).
    pub tailwind_globals_css: Vec<String>,
    /// Repo-relative path to `tailwind.config.*` for Tailwind v3.
    pub tailwind_config: Option<String>,
    /// Optional absolute glob strings appended to Tailwind v3's `content:` via
    /// a scratch wrapper preset. Kept as strings since globs cannot be canonicalised.
    pub tailwind_content: Vec<String>,
    /// Optional CSS-in-JS engine spec.
    pub css_engine: Option<&'a crate::importer::css_engines::CssEngineSpec>,
    /// True when `styleCache.kind` names a runtime CSS-in-JS library, so a
    /// bundle with no CSS file is expected.
    pub runtime_style_cache: bool,
    /// Repo-relative path to `panda.config.*`. Required when `css_engine` is Panda.
    pub panda_config: Option<String>,
    /// User-declared `import '<path>';` specifiers prepended to the entry
    /// alongside the engine's defaults.
    pub css_engine_imports: Vec<String>,
    /// Skip the engine's default `entry_imports` and prepend only `css_engine_imports`.
    pub css_engine_imports_replace_defaults: bool,
    /// UnoCSS build-time configuration (`unocss.build:`).
    pub unocss_build: Option<UnocssBuildSpec>,
    /// Extra UnoCSS safelist entries (manifest safelist plus icon classes
    /// harvested from `components[].snippet`).
    pub unocss_extra_safelist: Vec<String>,
    /// Vite `define:` entries as `(key, json_encoded_value)` rendered verbatim.
    pub defines: &'a [(String, String)],
    /// Emit source maps alongside the bundle (`publish --build-only --emit-bundle`).
    /// Kept false on published builds because `collect_bundle_assets` walks all of `dist/`.
    pub sourcemap: bool,
    /// Build with the repo's own bundler (`build.bundler`) when set.
    pub native: Option<super::native_build::NativeBuildOptions>,
}

/// Where an alias points. Modelled as an enum so callers cannot accidentally
/// join an empty path onto `repo_root` during post-build existence checks.
#[derive(Debug, Clone)]
pub enum AliasTarget {
    /// Repo-relative path resolved against `repo_root`.
    Path(String),
    /// Inline module source from `aliases[].source`, written into scratch and
    /// resolved against `__dirname`.
    Source(String),
}

/// One Vite alias entry passed to [`build_live_bundle`]. Mirrors
/// [`crate::live_source::init::AliasEntry`] without coupling to init-side types.
#[derive(Debug, Clone)]
pub struct BundleAlias {
    pub name: String,
    pub target: AliasTarget,
    /// Position in the manifest's `aliases:` list, included in the scratch
    /// filename so names with identical slugs (`@` and `#`) do not collide.
    pub index: usize,
}

impl BundleAlias {
    /// Deterministic filesystem-safe scratch filename for an inline alias, or
    /// `None` for a path alias. Must be deterministic for scratch snapshot checks.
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

/// Lowercase, collapse non-`[a-z0-9_]` runs to `-`, trim, cap at 40 chars.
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

/// UnoCSS build-time configuration extracted from `unocss.build:`.
#[derive(Debug, Clone, Default)]
pub struct UnocssBuildSpec {
    /// Optional repo-relative path to `uno.config.{ts,js,mjs,cjs}`. Passed via
    /// `configFile`; when `None`, UnoCSS uses its own config resolver.
    pub config: Option<String>,
    /// Repo-relative globals CSS paths imported alongside `virtual:uno.css`.
    pub globals_css: Vec<String>,
    /// Preset package names (`uno`, `attributify`, `icons`, etc.) installed as
    /// `@unocss/preset-<name>` in scratch devDeps.
    pub presets: Vec<String>,
    /// Class names to safelist (manifest safelist merged with snippet icon classes).
    pub safelist: Vec<String>,
}

impl UnocssBuildSpec {
    /// True when Statecraft should wire the `Unocss()` plugin itself. A
    /// `safelist`-only block feeds a user-wired `UnoCSS(...)` plugin in
    /// `build.pluginsSource` without adding a duplicate plugin instance.
    pub fn wires_the_plugin(&self) -> bool {
        self.config.is_some() || !self.globals_css.is_empty() || !self.presets.is_empty()
    }
}

/// Resolve all symlinks in `p` (e.g. `/tmp/app` -> `/private/tmp/app` on macOS).
/// Works for paths that do not exist yet by canonicalising the longest existing
/// prefix and re-attaching the remaining segments.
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
    // Canonicalise paths so scratch-relative imports do not cross symlink
    // boundaries (e.g. `/tmp` vs `/private/tmp` on macOS) where Vite's realpath
    // resolution fails.
    let repo_root = real_path(spec.repo_root);
    let spec = LiveBundleSpec {
        repo_root: &repo_root,
        scratch: real_path(&spec.scratch),
        entry_abs: real_path(&spec.entry_abs),
        ..spec
    };
    // Clear any prior build's npm export record so switching away from a
    // bundler that writes `package-exports.json` does not republish stale data.
    let _ = std::fs::remove_file(spec.scratch.join("package-exports.json"));
    // Computed before the build, which may run an install.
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
