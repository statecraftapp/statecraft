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

// Wall-clock cap on the repo's own dependency install.
//
// This was unbounded (`output_grouped`, i.e. `timeout: None`) while the Vite
// build had a 10-minute cap, so a wedged install was invisible to the daemon:
// only the worker's outer 20-minute SIGKILL fired, with no classification and
// no logs. With a cap here a slow install fails as "the install timed out" and
// leaves `install.log` on disk.
//
// 15 minutes sits below the worker's outer cap (`BUILD_TIMEOUT_MS`, 20 min in
// services/journey-worker/src/dsImport/bundlerRunner.ts) so the daemon always
// wins the race to classify. For scale, a 28-workspace Yarn Berry monorepo
// installs in well under a minute when build scripts are skipped.
const INSTALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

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

/// React identity externals — the specifiers a `kind: live` bundle must NOT
/// carry its own copy of. Every synthesised `vite.config.mjs` for a React
/// design system pins these as `external`, so the frame importmap is the
/// singleton authority for them and only them.
///
/// **This is the identity half of `externalSpec`, not all of it (issue #280).**
/// Externalising does two different jobs, and they were one list until the
/// difference started to cost something:
///
///   - **Identity.** The frame creates the React root, runs react-live's
///     transpile/eval, and mounts the router provider. The bundle's components
///     must come from the same React our root renders, and its `<Link>` must
///     read the same router context our provider set. Two copies is a broken
///     frame, not a version disagreement. That is this list.
///   - **A default.** `styled-components`, Emotion, `clsx`, `tailwind-merge`,
///     `class-variance-authority`, `@radix-ui/react-slot`, the styletron and
///     Ant Design internals were externalised for softer reasons — bundle size,
///     and sharing one instance with `additionalModules`. Once externalised,
///     something has to name a version, and that something was a URL hand-typed
///     into `hostPeers.ts`. `styled-components` was pinned to 5.3.11 in April
///     2026; v6 had shipped in June 2023, so the pin was a major behind on the
///     day it was chosen, and nothing watched for it.
///
/// A `kind: live` design system is a real repo on disk that has already
/// resolved a version, so it needs the first job and not the second. It gets
/// this list; everything else stays inlined at the version the repo installs.
/// Measured before the change across 78 real repos: 36 source imports of a
/// now-dropped specifier, 36 of 36 declared by the repo itself, 0 that would
/// fail to resolve.
///
/// `kind: npm` is unaffected and keeps the full set — it has no repo to read
/// from, so someone must name a version. That path never reaches this file; it
/// goes through the editor's `computeBaseExternals`.
///
/// The membership rule is NOT "the row is `locked`". `react/jsx-runtime` is an
/// unlocked `PeerEntry` that resolves in the browser through the locked
/// `react/` prefix, so dropping it would seat a second JSX runtime against the
/// host's React. The question is whether the specifier resolves to a locked
/// importmap key, exact-then-prefix — the same rule
/// `buildFrameImportmapEntries` applies. `liveBaselineExternals(framework)` in
/// `src/adapters/hostPeers.ts` is that derivation, and
/// `scripts/check-peer-parity.ts` check 1a set-compares this constant against
/// it. Run `npm run check-peer-parity` after editing.
///
/// A design system that does want a version other than the repo's — or a
/// package the canvas does not pin at all — says so with a top-level `peers:`
/// entry, which the build appends to this list and the frame importmap
/// resolves to the author's URL (issue #276). `peers:` is now the exception
/// rather than the fix.
const REACT_IDENTITY_EXTERNALS: &[&str] = &[
    "react",
    "react-dom",
    "react/jsx-runtime",
    // Routing libraries are externalised so the canvas's
    // `<CanvasRouterIsolation>` wrapper (which mounts `<MemoryRouter>` /
    // wouter `<Router>` providers above the rendered JSX) shares one
    // module instance with the bundle's consumer components. Inlining a
    // private copy puts the bundle's `<Link>` in a different
    // NavigationContext than the wrapper's `<MemoryRouter>` provides;
    // `useContext` then returns null and the canvas crashes with
    // `h.useContext(...) is null`.
    "react-router-dom",
    "wouter",
    "wouter/memory-location",
    "@tanstack/react-router",
    // Next.js framework primitives, externalised so user bundles emit
    // bare imports that resolve to the canvas's hand-authored shims at
    // `/canvas-shims/next-*.js` (see `public/canvas-shims/`). The real
    // Next packages only work inside `next dev` / `next build`, so
    // inlining them is both pointless (they wouldn't function) and
    // expensive (the Next runtime is enormous).
    "next/link",
    "next/navigation",
    "next/router",
];

/// Externalised for a `kind: npm` bundle, inlined for a `kind: live` one — the
/// complement of `REACT_IDENTITY_EXTERNALS` within `HOST_PEERS.react`'s
/// `externalSpec` set (issue #280).
///
/// The build never reads this. It exists so `build_errors` can say WHY a
/// package that used to resolve stopped resolving: a repo importing one of
/// these without declaring it built green while we silently supplied it, and
/// now fails with rollup's generic unresolved-import message. That message
/// names a real problem and none of the history behind it.
///
/// `check-peer-parity` asserts identity ∪ dropped covers every React
/// `externalSpec`, so a peer added to `hostPeers.ts` cannot land in neither
/// list and lose its message.
pub const REACT_DROPPED_EXTERNALS: &[&str] = &[
    "@emotion/react",
    "@emotion/styled",
    "@emotion/cache",
    "@ant-design/cssinjs",
    "@griffel/react",
    "class-variance-authority",
    "clsx",
    "tailwind-merge",
    "@radix-ui/react-slot",
    "styled-components",
    "styletron-react",
    "styletron-engine-atomic",
];

/// Vue identity externals. Vue 3 is pinned by the in-iframe Vue runtime
/// (`buildVueFrameSrcdoc.ts` imports `vue@3.5.13` via esm.sh); a user
/// bundle inlining its own Vue copy means two Vue instances, two app
/// trees, broken reactivity.
///
/// All four entries are identity, so issue #280 dropped nothing here and the
/// Vue side is unchanged. `@vue/shared` is stateless helpers whose second copy
/// would be harmless on its own, but `buildVueImportmapJson` re-points all four
/// together from one `vueVersion` — inlining it at the repo's version beside a
/// `vue` pinned at ours is a mismatch nothing would report, so it is locked and
/// stays external.
const VUE_IDENTITY_EXTERNALS: &[&str] = &[
    "vue",
    "@vue/shared",
    "@vue/runtime-core",
    "@vue/runtime-dom",
];

/// Specifiers a design system's `peers:` may never repoint, mirrored from
/// `HOST_PEERS[*].locked` in `src/adapters/hostPeers.ts` and diffed against it
/// by `scripts/check-peer-parity.ts`.
///
/// Two copies of React or Vue in one frame is not a version disagreement, it
/// is a broken frame: vnodes minted by one Vue runtime are silently refused by
/// the other (its markers are `Symbol()`, not `Symbol.for()`), a second React
/// breaks the host→iframe portal/ref bridge and the fiber walk that stamps
/// `data-pid`, a second `scheduler` means two task queues, and a second router
/// puts the bundle's `<Link>` in a different context than the canvas's own
/// provider (`useContext is null`).
///
/// The server's Zod schema refuses these too. Refusing here as well is what
/// makes the refusal cost nothing: `load_manifest` runs before install, so the
/// author is told in milliseconds rather than after a full build.
const LOCKED_PEER_SPECIFIERS: &[&str] = &[
    "@tanstack/react-router",
    "@vue/runtime-core",
    "@vue/runtime-dom",
    // Locked for lockstep rather than identity: a second copy of these
    // stateless helpers is harmless on its own, but `buildVueImportmapJson`
    // re-points all four Vue pins together from one `vueVersion` and has
    // always passed this one as `alsoLocked`, so it was never overridable in
    // practice. Saying so in the list is what keeps it externalised for a
    // `kind: live` build (issue #280).
    "@vue/shared",
    "next/link",
    "next/navigation",
    "next/router",
    "react",
    "react-dom",
    "react-dom/client",
    "react-router-dom",
    "scheduler",
    "vue",
    "wouter",
    "wouter/memory-location",
];

/// Trailing-slash importmap keys belonging to a locked entry. These are
/// prefixes, and have to be matched as such: `react/jsx-runtime` is carried as
/// its own UNLOCKED peer row (it is externalised, so it needs an
/// `externalSpec`) and resolves in the browser through the `react/` prefix. An
/// exact-match check alone would let a design system repoint it and load a
/// second React with nothing reporting it.
const LOCKED_PEER_PREFIXES: &[&str] = &["react-dom/", "react/"];

/// Whether `specifier` names a host pin that must stay a singleton with the
/// host. The union across both frameworks is deliberate — one manifest schema
/// serves React and Vue, and nothing legitimate wants to repoint the other
/// framework's runtime.
pub fn is_locked_peer_specifier(specifier: &str) -> bool {
    LOCKED_PEER_SPECIFIERS.contains(&specifier)
        || LOCKED_PEER_PREFIXES
            .iter()
            .any(|prefix| specifier.starts_with(prefix))
}

/// Externalised specifiers whose importmap pin exports no `default`.
///
/// Issue #262. A default import of one of these is a bundle that cannot load:
/// the canvas evaluates it as an ES module and the browser refuses with "The
/// requested module 'vue' does not provide an export named 'default'". The
/// build itself is green, so nothing else reports it.
///
/// Membership is a claim about the pinned file rather than about the npm
/// package. Most of these ship a CommonJS build that Node would hand you as a
/// default; what matters is that the file under `/vendor/` (built by
/// `vite.vendor-modules.ts` from the package's ES module build) has none.
/// `scripts/check-peer-parity.ts` verifies every entry offline on every
/// `npm run check`, in both directions: a listed pin that gains a default is
/// as wrong as an unlisted one that has none.
///
/// Deliberately not derived from `identity_externals(framework)`: this cuts
/// across both lists (`next/navigation` is React-side, the `@vue/*` four are
/// Vue-side) because it is keyed on the pin rather than the framework. It is
/// also not exhaustive over the importmap. `@ant-design/colors` and friends
/// have no default either, but they are importmap entries the bundler never
/// externalises, so a bundle cannot import them at all.
///
/// Issue #280 left every entry here in place even though the React CSS-in-JS
/// and utility names are no longer externalised by default, so a live bundle
/// emits no bare import for them and `scan_external_default_imports` cannot
/// see them. They are still reachable, and by exactly the route that makes
/// them wrong: a `peers:` override re-externalises the specifier — at which
/// point the scan filters it as `overridden`, because the claim here is about
/// the URL the HOST pins and an override says not to use it. Deleting them as
/// dead would also trip check 6a, which asserts every entry is externalised
/// somewhere in `HOST_PEERS` (still true — the `kind: npm` path).
///
/// User-declared `peers:` (Mechanism 2) carry URLs we do not control and are
/// deliberately out of scope.
const EXTERNALS_WITHOUT_DEFAULT_EXPORT: &[&str] = &[
    // Vue's own browser ESM build, which has named exports only. This is the
    // pin that produced issue #262.
    "vue",
    "@vue/shared",
    "@vue/runtime-core",
    "@vue/runtime-dom",
    // Our own shim. `next/link` and `next/router` do have defaults
    // (`export default Link` / `export default INERT_ROUTER`); this one is
    // named exports only, so the same bug sits here unhit on the React side.
    "next/navigation",
    // React peers whose pin has named exports only. `react`,
    // `react/jsx-runtime`, `react-dom`, `clsx`, `@emotion/styled`,
    // `@emotion/cache` and `styled-components` all carry an explicit
    // `export { default }` and must not be listed.
    "@ant-design/cssinjs",
    "class-variance-authority",
    "tailwind-merge",
    "@radix-ui/react-slot",
    "@emotion/react",
    "@griffel/react",
    "styletron-react",
    "styletron-engine-atomic",
    "react-router-dom",
    "wouter",
    "wouter/memory-location",
    "@tanstack/react-router",
];

/// Default Vue 3 version for the scratch SFC compiler (`@vue/compiler-sfc`)
/// and the in-iframe runtime. The two have to match, because Vue's compiler
/// and runtime are version-locked by design. We pin the scratch compiler to
/// this exact version rather than `^3.5.0`, so the toolchain install never
/// floats to a freshly-published `vue` patch whose lockstep
/// `@vue/compiler-*` siblings haven't propagated through the registry yet.
/// That is the ETARGET class in issue #177.
///
/// Single source of truth on the Rust side. The TS side mirrors it as
/// `DEFAULT_VUE_VERSION` in `src/adapters/hostPeers.ts`, which builds the
/// iframe importmap URL. Keep the two in lockstep, same convention as
/// `REACT_IDENTITY_EXTERNALS` / `scripts/check-peer-parity.ts`. A per-DS
/// `vueVersion` (manifest `--vue-version`) overrides both.
pub const DEFAULT_VUE_VERSION: &str = "3.5.47";

fn identity_externals(framework: Framework) -> &'static [&'static str] {
    match framework {
        Framework::React => REACT_IDENTITY_EXTERNALS,
        Framework::Vue => VUE_IDENTITY_EXTERNALS,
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
    let mut out: Vec<String> = identity_externals(framework)
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    for p in user_peers {
        if !out.iter().any(|existing| existing == p) {
            out.push(p.clone());
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct ToolchainInfo {
    pub node_version: String,
    pub package_manager: PackageManager,
    /// When true, install commands wrap the package-manager binary with
    /// `corepack <pm>` so the project's `package.json#packageManager`
    /// pin (e.g. `yarn@4.14.1`) routes to the right version. Set when
    /// the field is present and Corepack is on PATH; cleared when
    /// the user passes an explicit `--package-manager` override, which
    /// asks for the system binary rather than the pinned version.
    /// Added after mastodon and outline failed: the daemon shelled out to
    /// system yarn 1.x against repos pinning `yarn@4.x`.
    pub corepack: bool,
    /// Exact package-manager version to run, as `corepack <pm>@<version>`.
    /// `None` leaves the choice where it has always been — corepack's Last
    /// Known Good file, or the system binary. Set only from a version in
    /// `install.packageManager`.
    pub pinned_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManager {
    Npm,
    Pnpm,
    Yarn,
    Bun,
}

impl PackageManager {
    pub fn binary(self) -> &'static str {
        match self {
            PackageManager::Npm => "npm",
            PackageManager::Pnpm => "pnpm",
            PackageManager::Yarn => "yarn",
            PackageManager::Bun => "bun",
        }
    }

    /// Lowercase label for the package manager. Used by the importer's
    /// detection report and any other display surface that wants the
    /// "npm" / "pnpm" / "yarn" / "bun" string.
    pub fn as_str(self) -> &'static str {
        self.binary()
    }

    /// Parse a sidecar string (`"npm"` / `"pnpm"` / `"yarn"` / `"bun"`)
    /// case-insensitively. Returns `None` for anything else.
    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_lowercase().as_str() {
            "npm" => Some(PackageManager::Npm),
            "pnpm" => Some(PackageManager::Pnpm),
            "yarn" => Some(PackageManager::Yarn),
            "bun" => Some(PackageManager::Bun),
            _ => None,
        }
    }
}

/// Daemon-side install configuration captured at `init-live` time and
/// mirrored from the sidecar's four install fields. Pure data: the
/// build loop builds one of these per fire and hands it to
/// [`build_live_bundle`] (which honours it inside `install_deps` and
/// the install short-circuit).
///
/// Mirrors [`crate::live_source::init::InstallConfig`] so the same
/// values flow daemon-wide without re-validating.
#[derive(Debug, Clone, Default)]
pub struct InstallOverrides {
    /// Path *relative to the repo root* (may include `../`) where install
    /// runs. `None` → install runs in the repo root, matching pre-change
    /// behaviour.
    pub install_cwd: Option<String>,
    /// Verbatim install command override. When set, suppresses the other
    /// fields (we shell out to `sh -c "<this>"` from `install_cwd` and
    /// trust the user knows what they're doing).
    pub install_command: Option<String>,
    /// `install.packageManager`. `None` means the `packageManager` field in
    /// package.json decides, and a build that installs fails when that is
    /// missing too. See [`declared_package_manager`].
    pub package_manager: Option<PackageManager>,
    /// Skip the install step entirely (the user manages `node_modules`
    /// themselves; daemon proceeds straight to `vite build`).
    pub skip_install: bool,
    /// Run install lifecycle scripts (`postinstall` etc.). Off by default
    /// to keep arbitrary postinstalls from executing on import; opt in
    /// for repos that need a generated artifact (Nuxt's `.nuxt/`,
    /// patch-package, husky, native rebuilds).
    pub run_install_scripts: bool,
    /// Optional shell command run after install + before `vite build`,
    /// shelled from `install_cwd`. For monorepos that need to build
    /// workspace siblings before the entry can be bundled. See
    /// [`crate::live_source::sidecar::SidecarEntry::workspace_build_command`]
    /// for the full rationale.
    pub workspace_build_command: Option<String>,
    /// Scope → registry URL (issue #278). `default` / `*` sets the base
    /// registry; anything else is treated as a scope. See
    /// [`crate::live_source::manifest::ManifestInstall::registry`].
    pub registry: std::collections::BTreeMap<String, String>,
    /// The version from `install.packageManager: <pm>@<version>`. pnpm and
    /// Yarn run through Corepack at this version. Bun must already be at it.
    pub package_manager_version: Option<String>,
    /// Top-level `env:` from the manifest, set on every process the build
    /// starts (see [`crate::node_manager::register_manifest_env`]).
    pub env: std::collections::BTreeMap<String, String>,
    /// Top-level `node:` from the manifest: the version manager and exact
    /// Node version to build with (see
    /// [`crate::node_manager::register_manifest_node`]).
    pub node: Option<crate::node_manager::NodeBlock>,
    /// Run no command that writes into the repository: no install, no
    /// workspace build and no CSS-engine codegen. Set for every live build by
    /// the sync daemon (see `Manifest::live_build_inputs`) and by `statecraft
    /// publish --leave-repo-unchanged`, which Local mode uses to build the
    /// user's own folder. A folder with no `node_modules` fails with
    /// [`FOLDER_SETUP_NEEDED_TITLE`] and the commands to run. A folder that
    /// has them builds with what is there.
    pub leave_repo_unchanged: bool,
    /// The repository is a clone or copy that Statecraft made, such as the
    /// worker's clone of a repository (`statecraft publish
    /// --statecraft-clone`). Statecraft records each install it finishes there
    /// in [`INSTALL_DONE_MARKER`], and installs again when the record is
    /// missing, so an install that stopped part way is not used. Never set
    /// for the user's own folder: Statecraft writes no record there.
    pub statecraft_clone: bool,
}

/// The file in `node_modules` that records a finished install in a clone
/// Statecraft made. See [`InstallOverrides::statecraft_clone`].
pub const INSTALL_DONE_MARKER: &str = ".statecraft-install-done";

/// Whether the packages in `install_cwd` count as installed. In a clone
/// Statecraft made, that needs the record of a finished install too.
fn packages_installed(install_cwd: &Path, install: &InstallOverrides) -> bool {
    has_node_modules(install_cwd)
        && (!install.statecraft_clone || install_cwd.join("node_modules").join(INSTALL_DONE_MARKER).is_file())
}

/// Record a finished install in a clone Statecraft made. Does nothing in any
/// other folder.
fn record_install_done(install_cwd: &Path, install: &InstallOverrides) {
    if !install.statecraft_clone {
        return;
    }
    let nm = install_cwd.join("node_modules");
    if nm.is_dir() {
        if let Err(e) = fs::write(nm.join(INSTALL_DONE_MARKER), b"") {
            tracing::warn!("[bundler] could not record the finished install in {}: {e}", nm.display());
        }
    }
}

/// Remove the record before an install in a clone Statecraft made, so an
/// install that stops part way leaves no record behind.
fn clear_install_done(install_cwd: &Path, install: &InstallOverrides) {
    if install.statecraft_clone {
        let _ = fs::remove_file(install_cwd.join("node_modules").join(INSTALL_DONE_MARKER));
    }
}

/// What to add to a failed build that used packages Statecraft did not
/// install, such as those in the user's own folder: the install command, in
/// case an earlier install stopped part way. `None` in a clone Statecraft
/// made, when Statecraft installed, or when the install command is not
/// known.
fn packages_not_installed_by_statecraft_hint(install_cwd: &Path, install: &InstallOverrides) -> Option<String> {
    if install.statecraft_clone || install.skip_install || !has_node_modules(install_cwd) {
        return None;
    }
    if !install.leave_repo_unchanged && install_will_run(install_cwd, install) {
        return None;
    }
    let cmd = install_command_for(install_cwd, install)?;
    let dir = install_cwd.display();
    Some(format!(
        "Statecraft did not install the packages in {dir}. If an earlier install there stopped before \
         it finished, run `{cmd}` in {dir}, then try again."
    ))
}

/// The package a build error says it cannot find, when no `node_modules`
/// folder from `install_cwd` upwards has it. That is the evidence that the
/// install is missing or stopped part way. `None` for any other error: a
/// relative or absolute path, a package that is installed but not built, or a
/// failure that has nothing to do with packages.
fn package_missing_from_install(text: &str, install_cwd: &Path) -> Option<String> {
    const OPENERS: [(&str, char); 6] = [
        ("Cannot find package '", '\''),
        ("Cannot find module '", '\''),
        ("Could not resolve \"", '"'),
        ("Failed to resolve import \"", '"'),
        ("failed to resolve import \"", '"'),
        ("Can't resolve '", '\''),
    ];
    for (opener, close) in OPENERS {
        for (idx, _) in text.match_indices(opener) {
            let rest = &text[idx + opener.len()..];
            let Some(end) = rest.find(close) else { continue };
            let spec = &rest[..end];
            if spec.is_empty() || spec.starts_with('.') || spec.starts_with('/') || spec.contains(':') || spec.contains('\\') {
                continue;
            }
            let mut parts = spec.split('/');
            let first = parts.next().unwrap_or_default();
            let name = if first.starts_with('@') {
                match parts.next() {
                    Some(second) if !second.is_empty() => format!("{first}/{second}"),
                    _ => continue,
                }
            } else {
                first.to_string()
            };
            let installed = install_cwd
                .ancestors()
                .any(|dir| dir.join("node_modules").join(&name).exists());
            if !installed {
                return Some(name);
            }
        }
    }
    None
}

/// Add [`packages_not_installed_by_statecraft_hint`] to a failed build, and
/// offer the install command, only when the error names a package that is
/// not installed. Any other failure keeps its own message, because the
/// install would not fix it. Errors about setting up the folder or the
/// package manager already say what to do, so they are left as they are.
fn with_install_hint(mut err: ImportError, hint: Option<String>, install_cwd: &Path, install: &InstallOverrides) -> ImportError {
    let Some(hint) = hint else { return err };
    if [FOLDER_SETUP_NEEDED_TITLE, PACKAGE_MANAGER_MISSING_TITLE].contains(&err.title.as_str()) {
        return err;
    }
    let text = format!("{}\n{}", err.title, err.detail);
    let Some(missing) = package_missing_from_install(&text, install_cwd) else { return err };
    let hint = format!("The build could not find `{missing}`, and it is not in node_modules. {hint}");
    err.suggestion = Some(match err.suggestion.take() {
        Some(s) if !s.trim().is_empty() => format!("{s}\n\n{hint}"),
        _ => hint,
    });
    if err.command.is_none() && install.leave_repo_unchanged {
        err.command = crate::setup_command::install(install_cwd, install);
    }
    err
}

/// Error title for a build that needs a command run in the user's folder
/// first. The DS-import worker matches on it, so keep it stable.
pub const FOLDER_SETUP_NEEDED_TITLE: &str = "Folder needs setting up";

/// Error title for a build whose package manager is not declared.
pub const PACKAGE_MANAGER_MISSING_TITLE: &str = "Package manager not set";

/// What to add so Statecraft knows the package manager. Shown in every error
/// about a missing package manager.
pub const PACKAGE_MANAGER_MISSING_FIX: &str = "Add `install.packageManager: pnpm` (or npm, yarn, bun) to statecraft.yaml, \
     or set `packageManager` in package.json.";

/// The error for a build that must install packages in `install_cwd` when
/// nothing declares the package manager. Statecraft does not read lockfiles
/// to choose one, and it does not fall back to npm.
pub fn package_manager_missing_error(install_cwd: &Path) -> ImportError {
    ImportError {
        command: None,
        title: PACKAGE_MANAGER_MISSING_TITLE.to_string(),
        detail: format!(
            "Statecraft does not know which package manager {} uses. It does not guess from lockfiles.",
            install_cwd.display()
        ),
        suggestion: Some(PACKAGE_MANAGER_MISSING_FIX.to_string()),
        log_path: None,
    }
}

/// The package manager the repo declares, in this order:
///
/// 1. `install.packageManager` in statecraft.yaml.
/// 2. The `packageManager` field in `<install_cwd>/package.json`.
///
/// Returns the manager, the version given in statecraft.yaml if any, and
/// whether the choice came from package.json. `None` when neither is set.
/// Lockfiles are never read.
pub fn declared_package_manager(
    install_cwd: &Path,
    install: &InstallOverrides,
) -> Option<(PackageManager, Option<String>, bool)> {
    if let Some(pm) = install.package_manager {
        return Some((pm, install.package_manager_version.clone(), false));
    }
    read_package_manager_field(install_cwd).map(|pm| (pm, None, true))
}

/// The install command for `install_cwd`, taken only from what the repo
/// declares: `install.installCommand`, `install.packageManager`, or the
/// `packageManager` field in package.json. `None` when none of those is set.
///
/// pnpm and Yarn declared in package.json run through Corepack, so the command
/// shown is `corepack <pm> install`. Any package manager but Bun declared with
/// a version in `install.packageManager` runs as `corepack <pm>@<v> install`. A bare `yarn` may not be on PATH. That is
/// also why Yarn with `yarnPath` in `.yarnrc.yml` gets `corepack yarn install`.
pub fn install_command_for(install_cwd: &Path, install: &InstallOverrides) -> Option<String> {
    if let Some(cmd) = install.install_command.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        return Some(cmd.to_string());
    }
    let (pm, version, from_package_json) = declared_package_manager(install_cwd, install)?;
    let corepack_pm = matches!(pm, PackageManager::Pnpm | PackageManager::Yarn);
    Some(match version {
        // npm with a version runs through Corepack too (`explicit_toolchain`).
        Some(v) if corepack_pm || pm == PackageManager::Npm => format!("corepack {}@{v} install", pm.binary()),
        _ if corepack_pm && from_package_json => format!("corepack {} install", pm.binary()),
        _ if pm == PackageManager::Yarn && yarn_path_declared(install_cwd) => "corepack yarn install".to_string(),
        _ => format!("{} install", pm.binary()),
    })
}

/// Whether a `.yarnrc.yml` in `install_cwd`, or a folder above it, sets
/// `yarnPath`. Yarn reads that file from the folder it runs in and every
/// folder above, so this looks in the same places. The search stops at the
/// first folder with a `.git`, which is the top of the repository.
fn yarn_path_declared(install_cwd: &Path) -> bool {
    for dir in install_cwd.ancestors() {
        if let Ok(text) = fs::read_to_string(dir.join(".yarnrc.yml")) {
            if text.lines().any(|l| l.trim_start().starts_with("yarnPath:")) {
                return true;
            }
        }
        if dir.join(".git").exists() {
            break;
        }
    }
    false
}

/// Whether [`install_phase`] runs an install in `install_cwd` for these
/// settings. Ignores `leave_repo_unchanged`, which never installs.
pub fn install_will_run(install_cwd: &Path, install: &InstallOverrides) -> bool {
    !install.skip_install
        && (install.install_command.is_some()
            || install.workspace_build_command.is_some()
            || !packages_installed(install_cwd, install))
}

/// Whether `command` runs through Corepack, such as `corepack yarn install`.
fn runs_through_corepack(command: &str) -> bool {
    command.split_whitespace().next() == Some("corepack")
}

/// The error for a folder with no `node_modules` in a build that must leave
/// the folder unchanged. It names the folder and the commands to run there.
///
/// `corepack_installed` says whether Corepack runs under the Node this build
/// uses. When the install command needs Corepack and it is missing, the error
/// says so, lists `npm install -g corepack` first, and offers only that
/// command to run, since the install command would fail.
fn folder_setup_error(install_cwd: &Path, install: &InstallOverrides, corepack_installed: bool) -> ImportError {
    let dir = install_cwd.display();
    let install_cmd = install_command_for(install_cwd, install);
    let corepack_missing = !corepack_installed && install_cmd.as_deref().is_some_and(runs_through_corepack);
    let detail = match install_cmd {
        Some(cmd) => {
            let mut steps = Vec::new();
            if corepack_missing {
                steps.push(crate::setup_command::COREPACK_INSTALL.to_string());
            }
            steps.push(cmd.clone());
            if let Some(ws) = install.workspace_build_command.as_deref() {
                steps.push(ws.to_string());
            }
            let list = steps.iter().map(|s| format!("  {s}")).collect::<Vec<_>>().join("\n");
            let what = if steps.len() == 1 { "this command" } else { "these commands, in order" };
            let corepack_note = if corepack_missing {
                format!(
                    " `{cmd}` needs Corepack, and Corepack is not installed for the Node this build uses."
                )
            } else {
                String::new()
            };
            format!(
                "The packages in {dir} are not installed, and Statecraft does not install them without asking.{corepack_note} \
                 Run {what} in {dir}, then try again:\n\n{list}"
            )
        }
        None => format!(
            "The packages in {dir} are not installed, and Statecraft does not install them without asking. \
             Statecraft does not know which package manager {dir} uses. {PACKAGE_MANAGER_MISSING_FIX} \
             Then install the packages in {dir} and try again."
        ),
    };
    // Only one command is offered to run. A workspace build command is shown,
    // and the user runs it. When Corepack is missing, the install command
    // cannot run, so the offer is `npm install -g corepack`, and only when
    // the declared package manager is one that runs through Corepack.
    let command = if corepack_missing {
        declared_package_manager(install_cwd, install)
            .filter(|(pm, version, _)| *pm != PackageManager::Npm || version.is_some())
            .map(|(pm, _, _)| crate::setup_command::corepack(install_cwd, pm.binary()))
    } else {
        crate::setup_command::install(install_cwd, install)
    };
    ImportError {
        title: FOLDER_SETUP_NEEDED_TITLE.to_string(),
        detail,
        suggestion: None,
        log_path: None,
        command,
    }
}

/// [`folder_setup_error`], checking Corepack under the Node this build uses
/// when the install command needs it. Checks only. Installs nothing.
async fn folder_setup_error_checked(install_cwd: &Path, install: &InstallOverrides) -> ImportError {
    let needs_corepack = install_command_for(install_cwd, install).as_deref().is_some_and(runs_through_corepack);
    let corepack_installed = !needs_corepack || crate::node_manager::corepack_available_for(install_cwd).await;
    folder_setup_error(install_cwd, install, corepack_installed)
}

/// The toolchain for an explicit `install.packageManager`. With a version,
/// pnpm and Yarn run as `corepack <pm>@<version>`. Bun has no Corepack
/// support, so the installed `bun` must report that version.
pub(super) fn explicit_toolchain(
    pm: PackageManager,
    version: Option<&str>,
) -> Result<ToolchainInfo, ImportError> {
    let node_version = probe_node_version()?;
    let Some(version) = version else {
        // An explicit `install.packageManager` with no version means "run
        // this binary".
        return Ok(ToolchainInfo { node_version, package_manager: pm, corepack: false, pinned_version: None });
    };
    if pm == PackageManager::Bun {
        let found = std::process::Command::new("bun")
            .arg("--version")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        if found.as_deref() != Some(version) {
            return Err(ImportError {
                command: None,
                title: "Wrong Bun version".into(),
                detail: format!(
                    "`install.packageManager` asks for bun@{version}, but the installed Bun is {}.",
                    found.as_deref().unwrap_or("not found")
                ),
                suggestion: Some(format!(
                    "Install Bun {version} on this machine, or change `install.packageManager` in statecraft.yaml."
                )),
                log_path: None,
            });
        }
        return Ok(ToolchainInfo { node_version, package_manager: pm, corepack: false, pinned_version: None });
    }
    Ok(ToolchainInfo { node_version, package_manager: pm, corepack: true, pinned_version: Some(version.to_string()) })
}

/// Normalise a `install.registry` key to a scope with its leading `@`, or
/// `None` for the base-registry entry. Keys are taken verbatim apart from the
/// `@` being optional, so a manifest may write either `"@nulogy"` or
/// `"nulogy"`.
fn registry_scope(key: &str) -> Option<String> {
    if key == "default" || key == "*" {
        None
    } else if key.starts_with('@') {
        Some(key.to_string())
    } else {
        Some(format!("@{key}"))
    }
}

/// Render `install.registry` as package-manager CLI flags.
///
/// npm and pnpm both accept `--registry <url>` for the base and
/// `--@scope:registry=<url>` for a scope; pnpm additionally accepts the
/// `--config.` prefix, and that is the form measured to work against a
/// project `.npmrc` that disagrees. The env-var form does not: setting
/// `npm_config_@scope:registry` had no effect under pnpm with a project
/// `.npmrc` in play, which is what forced `installCommand` on the repo that
/// reported this.
///
/// **Bun takes the base entry only.** `bun --@scope:registry=<url> install`
/// is not a parse error — it is silently ignored, measured against bun 1.2.9:
/// the install went on resolving the scoped package from
/// `registry.npmjs.org`, while `--registry=<url>` reached the URL given. Bun's
/// scoped-registry lever is `[install.scopes]` in `bunfig.toml`, a file in the
/// repo, and Statecraft does not write into the repo it builds. So the scoped
/// entry is dropped here and reported by [`registry_support_warnings`], on the
/// rule that a build which ignores something says so.
///
/// **Yarn takes neither**, and is handled by [`registry_env`]: Berry rejects
/// `--registry` as deprecated and reads `YARN_NPM_REGISTRY_SERVER` instead.
pub fn registry_flags(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<String> {
    if pm == PackageManager::Yarn {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (key, url) in registry {
        // `--config.` is pnpm's spelling and the one that beats a project
        // `.npmrc`. npm and bun read the plain form.
        let prefix = if pm == PackageManager::Pnpm { "--config." } else { "--" };
        match registry_scope(key) {
            None => out.push(format!("{prefix}registry={url}")),
            Some(scope) => {
                if pm == PackageManager::Bun {
                    continue;
                }
                out.push(format!("{prefix}{scope}:registry={url}"));
            }
        }
    }
    out
}

/// Render `install.registry` as environment variables, for the managers whose
/// levers are not flags.
///
/// Yarn only. Berry answers `--registry` with `YN0050: The --registry option
/// is deprecated; prefer setting npmRegistryServer in your .yarnrc.yml file`,
/// and reads `YARN_NPM_REGISTRY_SERVER` from the environment instead
/// (measured against yarn 3.8.3). Yarn Classic has no `--registry` on
/// `install` either but does read npm's `npm_config_registry`, so both are
/// set: each manager ignores the other's.
///
/// The base entry only. Berry's env-var override flattens a setting name to
/// SCREAMING_SNAKE, and `npmScopes` is a *map*, so there is no name for one of
/// its members — `YARN_NPM_SCOPES_<SCOPE>_NPM_REGISTRY_SERVER` is refused
/// outright (`Unrecognized or legacy configuration settings found:
/// npmScopesScopeyNpmRegistryServer`). Expressing it needs `.yarnrc.yml`, a
/// file in the repo. See [`registry_support_warnings`].
pub fn registry_env(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<(String, String)> {
    if pm != PackageManager::Yarn {
        return Vec::new();
    }
    match registry
        .get("default")
        .or_else(|| registry.get("*"))
    {
        Some(url) => vec![
            ("YARN_NPM_REGISTRY_SERVER".to_string(), url.clone()),
            ("npm_config_registry".to_string(), url.clone()),
        ],
        None => Vec::new(),
    }
}

/// Report the `install.registry` entries this package manager was not given.
///
/// A manifest key that parses, validates, renders into `statecraft.yaml` and
/// then changes nothing is the failure #256 exists to prevent — and the
/// auth-failure suggestion in `classify_install_error` sends people to this
/// exact key, so the silence would land on someone who was following our own
/// advice.
pub fn registry_support_warnings(
    registry: &std::collections::BTreeMap<String, String>,
    pm: PackageManager,
) -> Vec<BuildWarning> {
    let mut out = Vec::new();
    if !matches!(pm, PackageManager::Yarn | PackageManager::Bun) {
        return out;
    }
    let scopes: Vec<String> = registry
        .keys()
        .filter_map(|k| registry_scope(k))
        .collect();
    if !scopes.is_empty() {
        let (file, block) = match pm {
            PackageManager::Yarn => (".yarnrc.yml", "`npmScopes:`"),
            _ => ("bunfig.toml", "`[install.scopes]`"),
        };
        out.push(BuildWarning::new(
            "registry_scope_unsupported",
            format!(
                "`install.registry` names {} scope(s) ({}) that {} cannot be given on the \
                 command line, so the install resolved them from its default registry. {}'s \
                 scoped-registry setting lives in {block} in `{file}`, a file in your repo — \
                 Statecraft does not write there. Commit it yourself, or set \
                 `install.packageManager: npm` (or `pnpm`), which do take the flag.",
                scopes.len(),
                scopes.join(", "),
                pm.binary(),
                pm.binary(),
            ),
        ));
    }
    out
}

/// The toolchain for the package manager the repo declares. See
/// [`declared_package_manager`] for where it comes from. Fails with
/// [`package_manager_missing_error`] when nothing declares one.
///
/// `install.packageManager` runs that binary, or `corepack <pm>@<version>`
/// when it gives a version (see [`explicit_toolchain`]). The `packageManager`
/// field in package.json runs through Corepack when Corepack is on PATH, so
/// the pinned version runs. Without Corepack it runs the system binary.
pub fn resolve_toolchain(install_cwd: &Path, install: &InstallOverrides) -> Result<ToolchainInfo, ImportError> {
    match declared_package_manager(install_cwd, install) {
        Some((pm, version, false)) => explicit_toolchain(pm, version.as_deref()),
        Some((pm, _, true)) => {
            let node_version = probe_node_version()?;
            tracing::info!(
                "[bundler] package manager `{}` from the packageManager field in {}",
                pm.binary(),
                install_cwd.join("package.json").display(),
            );
            Ok(ToolchainInfo {
                node_version,
                package_manager: pm,
                corepack: corepack_available(),
                pinned_version: None,
            })
        }
        None => Err(package_manager_missing_error(install_cwd)),
    }
}

/// `node --version` probe. Every build runs it first, so a missing Node is
/// reported before anything else.
pub fn probe_node_version() -> Result<String, ImportError> {
    match std::process::Command::new("node").arg("--version").output() {
        Ok(out) if out.status.success() => {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        }
        // A spawn that fails for a reason other than "no such binary" is not a
        // missing Node, and saying it is sends the engineer to install software
        // they already have. The case that showed this: at the
        // launchd-inherited `RLIMIT_NOFILE` of 256, `spawn` returns EMFILE and
        // this arm reported "Node.js not found — install Node 18 or later"
        // against a `node` that was installed and on `PATH`. See
        // `crate::fd_limit`.
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(ImportError {
            command: None,
            title: "Couldn't run `node`".to_string(),
            detail: format!(
                "`node --version` could not be started: {err}. This is not a missing Node — \
                 the binary was found and the operating system refused to run it."
            ),
            suggestion: Some(
                "If this says \"Too many open files\", the daemon is out of file descriptors: \
                 relaunch it, and check that the open-file limit was raised at start-up."
                    .to_string(),
            ),
            log_path: None,
        }),
        _ => Err(ImportError {
            command: None,
            title: "Node.js not found".to_string(),
            detail: "`node --version` failed. The importer spawns a local Vite build against your project's node_modules.".to_string(),
            suggestion: Some(
                "Install Node 18 or later (https://nodejs.org) and re-run the import.".to_string(),
            ),
            log_path: None,
        }),
    }
}

/// Read the `packageManager` field from `<install_cwd>/package.json` and
/// map it to a `PackageManager` enum. Returns `None` when the file is
/// missing, unparseable, the field is absent, or the package-manager
/// name is not npm, pnpm, yarn or bun. The version part is ignored here:
/// Corepack reads it directly from the same package.json when run from
/// `install_cwd`.
pub(crate) fn read_package_manager_field(install_cwd: &Path) -> Option<PackageManager> {
    let pkg_json_path = install_cwd.join("package.json");
    let content = fs::read_to_string(&pkg_json_path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&content).ok()?;
    let raw = value.get("packageManager")?.as_str()?;
    // Strip the optional `+sha512-...` integrity suffix that Corepack
    // accepts (and pnpm/yarn write) so the leading `<pm>@<v>` parses.
    let spec = raw.split('+').next().unwrap_or(raw);
    let (name, _version) = spec.split_once('@')?;
    PackageManager::from_str_opt(name.trim())
}

/// Probe Corepack at toolchain-detect time. We call `corepack --version`
/// rather than just checking PATH so the result reflects what would
/// actually run when the install fires (caches the answer in the
/// returned `ToolchainInfo`). Failures (binary missing, non-zero exit,
/// IO error) all fall through to "no Corepack", and the system binary
/// runs instead.
fn corepack_available() -> bool {
    std::process::Command::new("corepack")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Probe a system `pnpm` on PATH. Used by the npm 11 `ruleset` auto-retry
/// ([`run_repo_pnpm_fallback_install`]), which deliberately prefers the
/// system binary over `corepack pnpm`: empirically, Corepack consumes
/// `COREPACK_ENABLE_STRICT` for its own pm-matching and its bundled pnpm
/// still hard-errors on a repo's npm-pinned `packageManager` field, while
/// system pnpm honours `COREPACK_ENABLE_STRICT=0` and downgrades that to a
/// warning. Same probe shape as [`corepack_available`].
fn system_pnpm_available() -> bool {
    std::process::Command::new("pnpm")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Error title for a build that needs Corepack, which is not installed.
pub const COREPACK_MISSING_TITLE: &str = "Corepack is not installed";

/// The error for a build whose package manager runs through Corepack when
/// Corepack is missing. It offers `npm install -g corepack` for the user to
/// choose to run.
pub fn corepack_missing_error(install_cwd: &Path, pm: PackageManager) -> ImportError {
    let bin = pm.binary();
    ImportError {
        title: COREPACK_MISSING_TITLE.to_string(),
        detail: format!(
            "{} uses {bin}. Statecraft runs {bin} through Corepack, and Corepack is not installed \
             for the Node this build uses. Statecraft does not install it without asking.",
            install_cwd.display(),
        ),
        suggestion: Some(format!(
            "Run `{}`, then build again.",
            crate::setup_command::COREPACK_INSTALL
        )),
        log_path: None,
        command: Some(crate::setup_command::corepack(install_cwd, bin)),
    }
}

/// Last-chance gate before [`install_deps`]: make sure the resolved
/// package manager can actually run. npm always ships with Node, but
/// yarn/pnpm/bun may be absent, and a newer Node may not bundle Corepack to
/// run them (nvm's Node 26 ships only node/npm/npx). When the bare binary
/// won't run under the build's Node, the install goes through
/// `corepack <pm> install` (which `install_deps` already knows how to do once
/// `corepack == true`).
///
/// Statecraft does not install Corepack. When the install needs it and it is
/// missing, the build stops with [`corepack_missing_error`].
async fn preflight_package_manager(
    toolchain: &mut ToolchainInfo,
    install_cwd: &Path,
) -> Result<(), ImportError> {
    let pm = toolchain.package_manager;
    // npm ships with Node, unless a version is declared: `npm@<v>` runs
    // through Corepack, so Corepack is checked for it too.
    if pm == PackageManager::Npm && !toolchain.corepack {
        return Ok(());
    }
    if !toolchain.corepack {
        if binary_runs(pm.binary(), install_cwd).await {
            return Ok(());
        }
        tracing::info!(
            "[bundler] `{}` not runnable for {}; routing the install through corepack",
            pm.binary(),
            install_cwd.display(),
        );
    }
    if !crate::node_manager::corepack_available_for(install_cwd).await {
        return Err(corepack_missing_error(install_cwd, pm));
    }
    toolchain.corepack = true;
    Ok(())
}

/// Whether `<bin> --version` runs successfully under the Node
/// [`node_manager::build_command`] selects for `install_cwd`. Distinct
/// from [`corepack_available`] (which probes the daemon's global PATH):
/// this honours a repo's Node pin, so a binary that only exists under the
/// pinned Node is still found.
async fn binary_runs(bin: &str, install_cwd: &Path) -> bool {
    let mut cmd = crate::node_manager::build_command(bin, install_cwd);
    cmd.arg("--version")
        .current_dir(install_cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    cmd.status().await.map(|s| s.success()).unwrap_or(false)
}






/// Which Tailwind integration (if any) the bundler should wire up.
/// Decided from the resolved config's paths:
///   - v4 if any globals file contains `@theme` / `@import "tailwindcss"`
///   - v3 if `--tailwind-config` was supplied
///   - None otherwise: the no-Tailwind path used by PlainReact and
///     any non-Tailwind shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TailwindMode {
    V3,
    V4,
    None,
}

impl TailwindMode {
    /// Parse the sidecar's string form (`"v3"` / `"v4"` / `"none"` /
    /// absent) into the enum. Anything else is treated as `None`;
    /// validation already happens at sidecar-write time
    /// (`sidecar::normalise_tailwind_mode`) so reaching this branch with
    /// an invalid value would indicate hand-edited corruption, in which
    /// case the safest fallback is the no-Tailwind path.
    pub fn from_sidecar(raw: Option<&str>) -> Self {
        match raw {
            Some("v3") => Self::V3,
            Some("v4") => Self::V4,
            _ => Self::None,
        }
    }
}




/// Does any provided globals file already carry the Tailwind entry directive
/// for `mode`? v3 keys on `@tailwind utilities` (base and components without
/// utilities emit almost no useful CSS); v4 keys on `@import "tailwindcss"`
/// (either quote style).
///
/// The motivating case: a monorepo component package (`@dub/ui`) whose
/// `globalsCss` points at the package's token/theme CSS, while the `@import
/// "tailwindcss";` (v4) lives in the app's globals
/// (`apps/web/.../globals.css`). Without the directive Tailwind emits theme
/// vars and zero utilities, so the bundle succeeds but every component renders
/// unstyled. When this returns false the caller injects the directive
/// defensively. Missing or unreadable files count as absent.
fn globals_contain_tw_directives(globals_css: &[PathBuf], mode: TailwindMode) -> bool {
    for p in globals_css {
        let Ok(src) = fs::read_to_string(p) else {
            continue;
        };
        match mode {
            TailwindMode::V3 => {
                if src.contains("@tailwind utilities") {
                    return true;
                }
            }
            TailwindMode::V4 => {
                if src.contains("@import \"tailwindcss\"")
                    || src.contains("@import 'tailwindcss'")
                {
                    return true;
                }
            }
            TailwindMode::None => return false,
        }
    }
    false
}


/// PostCSS config combining Tailwind v3 (when active) with any CSS-in-JS
/// engine PostCSS plugin contributions (e.g. Panda's `@pandacss/postcss`).
/// Panda recommends running before Tailwind, so engine plugins are
/// emitted first when both are present.
///
/// Emits explicit `import` statements plus an array-shape plugins list of
/// invoked factories (e.g. `pandacss()`). The object-shape form (`plugins:
/// { '@pandacss/postcss': {} }`) does not work for Panda: postcss-load-config
/// passes the module's default export through without invoking it, and
/// PostCSS then rejects it with "[object Object] is not a PostCSS plugin".
/// Calling the factory in user-space sidesteps that. The scratch
/// package.json declares `"type": "module"`, so ESM `import` works.
fn synthesise_postcss_config_combined(
    repo_root: &Path,
    tailwind_config: Option<&Path>,
    tailwind_mode: TailwindMode,
    engine_postcss_plugins: &[&str],
) -> String {
    // (ident, npm path) pairs in emission order.
    let mut imports: Vec<(String, String)> = Vec::new();
    let mut invocations: Vec<String> = Vec::new();

    for pkg in engine_postcss_plugins {
        let ident = postcss_plugin_ident(pkg);
        imports.push((ident.clone(), pkg.to_string()));
        invocations.push(format!("{ident}()"));
    }
    if matches!(tailwind_mode, TailwindMode::V3) {
        let tw = tailwind_config
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| repo_root.join("tailwind.config.js"));
        let tw_str = tw.to_string_lossy().replace('\\', "/");
        imports.push(("tailwindcss".to_string(), "tailwindcss".to_string()));
        imports.push(("autoprefixer".to_string(), "autoprefixer".to_string()));
        invocations.push(format!("tailwindcss({{ config: {tw_str:?} }})"));
        invocations.push("autoprefixer()".to_string());
    }

    let mut out = String::new();
    for (ident, path) in &imports {
        out.push_str(&format!("import {ident} from {path:?};\n"));
    }
    out.push_str("export default {\n  plugins: [\n");
    for inv in &invocations {
        out.push_str(&format!("    {inv},\n"));
    }
    out.push_str("  ],\n};\n");
    out
}

/// Preflight: shell `npm view pkg@range version` for each devDep pin we're
/// about to write into the scratch's `package.json`, and abort before
/// `npm install` if any range matches zero published versions. Catches
/// regressions like `@pigment-css/vite-plugin@^0.0.32` (caret-on-0.0.x
/// requires an exact patch; that range matches no published version) at
/// config-emission time rather than after a multi-minute install run.
///
/// Cold cost: ~100 ms per pin (one round-trip to the npm registry).
/// Warm cost: ~free; npm caches the registry response. `npm` is already
/// guaranteed on PATH at this point, since the daemon shells `npm install`
/// two steps later. Sync `std::process::Command` because both call sites
/// (`build_bundle`, `write_local_scratch_files`) sit in sync code and a
/// sub-second registry round-trip is acceptable in those contexts.
fn assert_devdep_ranges_resolvable<'a, I>(
    pins: I,
    // `build.extraPackages` names. A pin in this set is the author's, so its
    // remediation is their manifest rather than our source tree (issue #263).
    extra_packages: &std::collections::BTreeMap<String, String>,
) -> Result<(), ImportError>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    for (pkg, range) in pins {
        let output = std::process::Command::new(statecraft_npm())
            .args(["view", &format!("{pkg}@{range}"), "version"])
            .output()
            .map_err(|e| {
                ImportError::plain(
                    "Couldn't run `npm view` to verify devDep pins",
                    e.to_string(),
                )
            })?;
        if !output.status.success() || output.stdout.trim_ascii().is_empty() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            // `@vue/compiler-sfc` is the only pin a user controls (via
            // `--vue-version` / manifest `vueVersion:`), so its remediation
            // points at their config. Every other pin here is hardcoded by
            // Statecraft, so a bad one needs a code fix.
            let extra_remediation;
            let remediation = if pkg == "@vue/compiler-sfc" {
                "Set `--vue-version` (or `vueVersion:` in your statecraft.yaml) to a real published Vue version, e.g. `3.5.13`, or omit it to use Statecraft's default."
            } else if extra_packages.contains_key(pkg) {
                // Sending the author to `bundler.rs` for a range they wrote
                // themselves is advice about the wrong repository.
                extra_remediation = format!(
                    "`{pkg}` is one of your `build.extraPackages` entries and `{range}` \
                     matches no published version. Fix the range in your \
                     `statecraft.yaml` (copy it from the package.json of whatever \
                     depends on it) or drop the entry."
                );
                extra_remediation.as_str()
            } else {
                "Update the pin in css_engines.rs or bundler.rs to a range that resolves."
            };
            return Err(ImportError::plain(
                format!("Pinned version not available on npm: {pkg}@{range}"),
                format!("{remediation} npm view stderr: {}", stderr.trim()),
            ));
        }
    }
    Ok(())
}


/// The repo's own PostCSS config file, when it has one at the repo root in a
/// form Node can import without a TypeScript loader.
///
/// Vite and Next.js read this file differently. Next.js accepts a plugins
/// array of package names (`plugins: ["@tailwindcss/postcss"]`, the shape
/// `create-next-app` writes) and `[name, options]` pairs. Vite reads it with
/// postcss-load-config, which accepts only an object keyed by package name
/// or an array of plugin functions, and fails the whole build on a string
/// with "Invalid PostCSS Plugin found at: plugins[0]".
fn find_repo_postcss_config(repo_root: &Path) -> Option<PathBuf> {
    ["postcss.config.mjs", "postcss.config.js", "postcss.config.cjs"]
        .iter()
        .map(|name| repo_root.join(name))
        .find(|p| p.is_file())
}

/// A scratch `postcss.config.js` that loads the repo's own PostCSS config and
/// hands Vite a plugins array it accepts.
///
/// Every plugin is resolved from the repo config's own directory, so a
/// scratch outside the repo's `node_modules` tree still finds it. Package
/// names, `[name, options]` pairs and the object form all become plugin
/// instances. An option of `false` disables a plugin, as it does in both
/// Next.js and postcss-load-config. A config that exports a function is
/// passed through unchanged, because only the repo knows what it returns.
///
/// In Tailwind v4 mode the scratch build already runs `@tailwindcss/vite`,
/// so the repo's own Tailwind PostCSS plugin is left out. Running both would
/// compile Tailwind twice, and only the Vite plugin's run carries the
/// utility safelist.
fn synthesise_repo_postcss_wrapper(repo_config: &Path, tailwind_mode: TailwindMode) -> String {
    let path = repo_config.to_string_lossy().replace('\\', "/");
    let skipped: &[&str] = if matches!(tailwind_mode, TailwindMode::V4) {
        &["@tailwindcss/postcss", "tailwindcss"]
    } else {
        &[]
    };
    let skipped = format!("{skipped:?}");
    format!(
        r#"import {{ createRequire }} from 'node:module';
import {{ pathToFileURL }} from 'node:url';

const repoConfig = {path:?};
const require = createRequire(repoConfig);
const mod = await import(pathToFileURL(repoConfig).href);
const config = mod.default ?? mod;
const skipped = new Set({skipped});

async function load(name, options) {{
  const m = await import(pathToFileURL(require.resolve(name)).href);
  const plugin = m.default ?? m;
  if (typeof plugin === 'function' && plugin.postcss === true) {{
    return options === undefined || options === true ? plugin() : plugin(options);
  }}
  return plugin;
}}

async function normalise(plugins) {{
  const entries = Array.isArray(plugins)
    ? plugins.map((p) => (typeof p === 'string' ? [p, undefined] : p))
    : Object.entries(plugins ?? {{}});
  const out = [];
  for (const entry of entries) {{
    if (Array.isArray(entry) && typeof entry[0] === 'string') {{
      if (entry[1] === false || skipped.has(entry[0])) continue;
      out.push(await load(entry[0], entry[1]));
    }} else if (entry) {{
      out.push(entry);
    }}
  }}
  return out;
}}

export default typeof config === 'function'
  ? config
  : {{ ...config, plugins: await normalise(config.plugins) }};
"#
    )
}

/// Derive a safe JS identifier from an npm package name.
///
/// `@pandacss/postcss` → `pandacss_postcss`, `tailwindcss` → `tailwindcss`,
/// `vite-plugin-foo` → `vite_plugin_foo`. Drops a leading `@`, then maps
/// every non-alphanumeric character to `_`. Prefixed with `_` if the
/// result would otherwise start with a digit.
fn postcss_plugin_ident(pkg: &str) -> String {
    let stripped = pkg.strip_prefix('@').unwrap_or(pkg);
    let mut ident: String = stripped
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' })
        .collect();
    if ident.starts_with(|c: char| c.is_ascii_digit()) {
        ident.insert(0, '_');
    }
    ident
}

/// Filename of the wrapper Tailwind config the bundler writes alongside
/// `postcss.config.js` when the manifest's `tailwind.build.content` array is
/// non-empty. Wraps the user's config as a preset + adds the
/// agent-supplied content globs. PostCSS then points at this wrapper
/// instead of the user's config directly. Only emitted in V3 mode;
/// V4 uses a Vite plugin (separate code path).
const TAILWIND_V3_WRAPPER_FILENAME: &str = "_statecraft_tailwind.config.ts";

/// Body of the wrapper tailwind config. Uses the user's config as a
/// preset (Tailwind merges presets recursively) and supplements
/// `content:` with the agent-supplied absolute globs. The user's own
/// `content:` array still applies, because preset content stacks with
/// config content per Tailwind's merge semantics. Monorepo shared-preset
/// configs that resolve to empty directories therefore lose nothing, and
/// the agent's paths catch the real source tree on top.
///
/// Written as TypeScript so Tailwind v3.4+'s built-in jiti loader
/// handles the `.ts` user-config `import` automatically. PostCSS itself
/// doesn't transpile TS, only Tailwind's own config loader does, so
/// we keep this file in the loader's hands.
fn synthesise_tailwind_v3_wrapper_config(
    user_tailwind_config: &Path,
    content_globs: &[String],
    theme_colors: &[String],
) -> String {
    let user_str = user_tailwind_config
        .to_string_lossy()
        .replace('\\', "/");
    let content_lines = content_globs
        .iter()
        .map(|p| format!("    {p:?},"))
        .collect::<Vec<_>>()
        .join("\n");
    let safelist_lines = utility_surface::v3_safelist_entries(theme_colors);
    format!(
        "// Auto-generated by statecraft bundler.\n\
         //\n\
         // Wrapper around the user's tailwind config that supplements\n\
         // `content:` with the agent-proposed glob patterns from\n\
         // `manifest.tailwind.build.content`. Tailwind resolves preset\n\
         // content paths relative to the preset's own file location —\n\
         // for monorepo shared-preset configs that's the wrong\n\
         // directory and every utility class gets purged. The globs\n\
         // below catch the actual source tree.\n\
         //\n\
         // Tailwind merges preset content + config content, so the\n\
         // user's own paths still apply.\n\
         //\n\
         // `safelist` is the v3 counterpart of the v4 `@source inline(...)`\n\
         // directives: every `content:` path above points into the design\n\
         // system's repo, but a Statecraft state's JSX lives in Backend and is\n\
         // scanned by nothing. Without the safelist those classes emit no CSS\n\
         // and do nothing on the canvas. See importer/utility_surface.rs.\n\
         import userConfig from {user_str:?};\n\
         const resolved = (userConfig?.default ?? userConfig) ?? {{}};\n\
         export default {{\n\
         \x20 presets: [resolved],\n\
         \x20 content: [\n{content_lines}\n  ],\n\
         \x20 safelist: [\n{safelist_lines}\n  ],\n\
         }};\n"
    )
}

fn write_tailwind_v3_wrapper(
    scratch: &Path,
    user_tailwind_config: &Path,
    content_globs: &[String],
    theme_colors: &[String],
) -> Result<PathBuf, ImportError> {
    let body =
        synthesise_tailwind_v3_wrapper_config(user_tailwind_config, content_globs, theme_colors);
    let wrapper_path = scratch.join(TAILWIND_V3_WRAPPER_FILENAME);
    fs::write(&wrapper_path, body)
        .map_err(|e| ImportError::plain("Couldn't write tailwind wrapper config", e.to_string()))?;
    Ok(wrapper_path)
}


/// Detect Tailwind's preflight reset in built CSS output, the canonical
/// "Tailwind actually ran" signal. The base layer always emits the
/// universal `box-sizing: border-box` reset whenever the framework
/// processed the entry (even on a zero-match content scan), so its
/// presence rules out the "Tailwind never ran" failure regardless of
/// any leftover duplicate `@tailwind` directives the inlined globals
/// contributed. v3 and v4 preflight both carry this rule.
fn css_has_tailwind_preflight(css: &[u8]) -> bool {
    let text = match std::str::from_utf8(css) {
        Ok(t) => t,
        Err(_) => return false,
    };
    // Tolerate the optional space minifiers may or may not keep.
    text.contains("box-sizing:border-box") || text.contains("box-sizing: border-box")
}

/// Detect the unexpanded Tailwind entry directive surviving in built
/// CSS output. On its own this does not prove Tailwind failed: in v3 the
/// bundler injects `@tailwind base/components/utilities` and inlines the
/// user's `globalsCss`, which often carries the same directives, so a
/// successful build expands one copy and the duplicate passes through
/// verbatim. The guard therefore pairs this with
/// [`css_has_tailwind_preflight`]:
/// a surviving directive plus no preflight means PostCSS (v3) / the
/// `@tailwindcss/vite` plugin (v4) never processed the entry at all, so
/// only the inlined plain CSS survived. See the guard in
/// `process_local_inputs`.
fn css_has_unprocessed_tailwind_directive(css: &[u8], mode: TailwindMode) -> bool {
    let text = match std::str::from_utf8(css) {
        Ok(t) => t,
        Err(_) => return false,
    };
    match mode {
        // v3: `@tailwind base/components/utilities;`. The `@tailwind`
        // at-rule keyword never appears in expanded output (whitespace
        // around it is irrelevant; the keyword itself is the signal).
        TailwindMode::V3 => text.contains("@tailwind"),
        // v4: `@import "tailwindcss";`, consumed by `@tailwindcss/vite`.
        // Strip whitespace so a minified `@import"tailwindcss"` matches.
        TailwindMode::V4 => {
            let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
            compact.contains("@import\"tailwindcss\"") || compact.contains("@import'tailwindcss'")
        }
        TailwindMode::None => false,
    }
}

/// Tailwind input-only at-rules that a successful Tailwind run always
/// expands away. If any survive in the built CSS, Tailwind never ran on
/// that source. Unlike [`css_has_unprocessed_tailwind_directive`] (which
/// is entry-directive-only and paired with a preflight check to tolerate
/// duplicate `@tailwind`s from inlined globals), these never appear in
/// valid expanded output, so they're an unambiguous "directives shipped
/// raw" signal. The unconditional post-build guard uses them to catch
/// the #179 C1 case: a repo with no `tailwind:` block ships
/// `@theme`/`@utility`/`@apply`/… verbatim and renders silently unstyled.
const TAILWIND_INPUT_DIRECTIVES: &[&str] =
    &["@tailwind", "@apply", "@theme", "@utility", "@custom-variant"];

mod css_warnings;
pub use css_warnings::{
    debug_applied_class_tokens, debug_class_coverage, scan_css_warnings,
    scan_dropped_css_imports_for_test, scan_external_default_imports,
    scan_manifest_aware_warnings, scan_missing_font_faces, scan_missing_icon_source,
};
#[allow(unused_imports)]
use css_warnings::*;


/// Colour token names declared by the design system's own theme, used to
/// safelist `text-*` / `bg-*` / `border-*` for the DS's semantic palette.
///
/// Best-effort by design: a globals.css that `@import`s its theme from another
/// file yields nothing here, and that's an acceptable partial result: the
/// built-in palette in the surface still applies, and the repo scan still
/// catches whatever the DS's own components use. Reading the file is allowed
/// to fail silently for the same reason; a missing colour costs one utility,
/// not the build.
fn harvest_theme_colors(globals_css: &[PathBuf]) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for path in globals_css {
        if let Ok(src) = fs::read_to_string(path) {
            all.extend(utility_surface::theme_color_names(&src));
        }
    }
    all.sort();
    all.dedup();
    all
}

fn synthesise_index_css_inner(
    repo_root: &Path,
    scratch: &Path,
    globals_css: &[PathBuf],
    components_dirs: &[PathBuf],
    tailwind_mode: TailwindMode,
) -> String {
    let mut out = String::new();
    match tailwind_mode {
        TailwindMode::V4 => {
            // If none of the provided globals carry the v4 entry directive,
            // inject it first (before the user globals) so utilities actually
            // generate. In a monorepo the `@import "tailwindcss";` lives in
            // the app's globals, not in the component package, so a DS
            // import pointing globalsCss at the package's token/theme CSS
            // would otherwise emit theme vars and zero utilities. Injecting
            // first lets any user `@theme` / `@layer` in the globals extend
            // the framework layers rather than be shadowed. Skipped when the
            // directive is already present (a real app globals.css) to avoid
            // a redundant double import. Mirrors the v3 branch's defensive
            // directive emission below.
            if !globals_contain_tw_directives(globals_css, TailwindMode::V4) {
                out.push_str("@import \"tailwindcss\";\n");
            }
            // v4: `@import` the user's globals.css by absolute path so any
            // `@source "../**/*.{ts,tsx}"` directives inside resolve
            // against the original file location. Inlining here would make
            // `..` resolve against the scratch dir, so Tailwind would scan
            // the wrong tree and miss all utility classes.
            for css_path in globals_css {
                let abs = css_path.to_string_lossy().replace('\\', "/");
                out.push_str(&format!("@import \"{abs}\";\n"));
            }
            // Explicit `@source` directives pointing Tailwind at every
            // supplied components dir. Without these, v4's auto-content
            // detection misses our scratch-dir setup: it doesn't walk
            // back to the user's source tree on its own. Paths are
            // absolute so the directive resolves unambiguously regardless
            // of where the CSS file is loaded from.
            for cdir in components_dirs {
                let abs = cdir.to_string_lossy().replace('\\', "/");
                out.push_str(&format!("@source \"{abs}/**/*.{{ts,tsx,js,jsx}}\";\n"));
            }
            // Also scan the user's whole src/ tree as a catch-all for
            // classes in barrel files / utils that reference utilities.
            let src_dir = repo_root.join("src");
            if src_dir.is_dir() {
                let abs = src_dir.to_string_lossy().replace('\\', "/");
                out.push_str(&format!("@source \"{abs}/**/*.{{ts,tsx,js,jsx}}\";\n"));
            }
            // Every `@source` above points at the DS's own repo. A Statecraft
            // state's JSX lives in Backend and is on none of these paths, so
            // Tailwind's scan never sees the classes a designer wrote: they
            // emit no CSS and silently do nothing on the canvas. Safelist the
            // utility surface so that cannot happen.
            out.push_str(&utility_surface::source_inline_directives(
                &harvest_theme_colors(globals_css),
            ));
        }
        TailwindMode::V3 => {
            // v3: the user's globals.css usually starts with `@tailwind base`
            // already, but a bare-primitives repo might not. Emit them
            // defensively: duplicate directives are harmless.
            //
            // The globals are inlined rather than `@import`ed the way v4 does
            // it, because these three directives have to come first and CSS
            // requires `@import` to precede every other rule. Inlining moves
            // the bytes to the scratch, so every relative reference inside them
            // is re-rooted by `rebase_css_relative_urls` — see issue #296,
            // where an unrebased `@import './fonts/Inter/inter.css'` was
            // silently dropped and the build stayed green.
            out.push_str("@tailwind base;\n");
            out.push_str("@tailwind components;\n");
            out.push_str("@tailwind utilities;\n\n");
            for css_path in globals_css {
                if let Ok(src) = fs::read_to_string(css_path) {
                    out.push_str(&format!("/* from {} */\n", css_path.display()));
                    out.push_str(&rebase_css_relative_urls(&src, css_path, scratch));
                    out.push('\n');
                }
            }
        }
        TailwindMode::None => {
            // No Tailwind. Inline any detected globals (users sometimes
            // have a small reset / font-face file even without Tailwind)
            // so the final bundle.css carries them. The entry still
            // `import './index.css'`s this file. Vite skips emitting a
            // `bundle.css` when it's empty and no component imports any
            // CSS, which is the expected CSS-in-JS behaviour.
            for css_path in globals_css {
                if let Ok(src) = fs::read_to_string(css_path) {
                    out.push_str(&format!("/* from {} */\n", css_path.display()));
                    out.push_str(&rebase_css_relative_urls(&src, css_path, scratch));
                    out.push('\n');
                }
            }
        }
    }
    out
}

/// Render the engineer's `--define` entries as the indented body of a
/// Vite `define:` block. Each line:
///
/// ```text
///       "BUILD_CONFIG": "{\"branch\":\"main\",\"sha\":\"abc\"}",
/// ```
///
/// A Vite define value is a string of JS source rather than a value. Vite hands
/// it to esbuild, which splices the characters in at each use site, so the
/// manifest's `value:` text needs one more layer of quoting than it looks like
/// it needs. That is why the value is JS-quoted here rather than pasted in raw:
///
/// | manifest `value:` | emitted            | reaches esbuild as |
/// |-------------------|--------------------|--------------------|
/// | `"1.0.0"`         | `"\"1.0.0\""`      | `"1.0.0"`          |
/// | `true`            | `"true"`           | `true`             |
/// | `globalThis.foo`  | `"globalThis.foo"` | `globalThis.foo`   |
///
/// Pasting raw was the previous behaviour and it broke two cases. A string
/// define emitted as `"1.0.0"` is a JS string whose content is `1.0.0`, so
/// esbuild sees a bare version number and dies with `Invalid define value (must
/// be an entity name or JS literal)`, minutes into the build, naming a file in
/// `node_modules` rather than the manifest. An entity-name define emitted as
/// `globalThis.foo` is a JS expression, evaluated in the config module's own
/// scope at config-load time, which does not substitute that name at the use
/// site. Only the bare literals (`true`, `42`, an object) survived, because
/// Vite `JSON.stringify`s a non-string define back into source.
///
/// Returns an empty string when there are no user defines, so the
/// surrounding `define:` block stays minimal for the common case.
fn render_user_defines(defines: &[(String, String)]) -> String {
    if defines.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for (key, value) in defines {
        // JS-quote both halves: the key so dotted-path keys
        // (`process.env.FOO`) and identifier keys (`BUILD_CONFIG`) both
        // render correctly, and the value because a define value is
        // source text (see the doc comment above).
        out.push_str(&format!("\x20   {:?}: {:?},\n", key, value));
    }
    out
}


/// Relative path from `from_dir` to `to`. Not pretty but avoids pulling
/// the `pathdiff` crate: we only need the basic case where both paths
/// are absolute and share a common prefix.
fn pathdiff_from(from_dir: &Path, to: &Path) -> PathBuf {
    let from_comps: Vec<_> = from_dir.components().collect();
    let to_comps: Vec<_> = to.components().collect();
    let mut common = 0;
    while common < from_comps.len()
        && common < to_comps.len()
        && from_comps[common] == to_comps[common]
    {
        common += 1;
    }
    let mut out = PathBuf::new();
    for _ in common..from_comps.len() {
        out.push("..");
    }
    for c in &to_comps[common..] {
        out.push(c);
    }
    out
}






fn has_node_modules(repo_root: &Path) -> bool {
    let nm = repo_root.join("node_modules");
    if !nm.is_dir() {
        return false;
    }
    // An empty `node_modules/` (left over from a previous `rm -rf` that
    // hit a permission glitch, or a fresh `mkdir node_modules` someone
    // ran by mistake) should not short-circuit install: it is
    // indistinguishable from "missing" for our purposes. npm writes
    // `.package-lock.json` and pnpm writes `.modules.yaml` when an install
    // finishes. pnpm creates `.pnpm/` when it starts, so a failed pnpm install
    // leaves `.pnpm/` alone, which must not count as installed.
    let has_lock = nm.join(".package-lock.json").exists() || nm.join(".modules.yaml").exists();
    if !has_lock {
        // No lockfile-derived marker. Fall back to "any non-dot entry".
        let Ok(mut entries) = fs::read_dir(&nm) else {
            return false;
        };
        return entries.any(|e| {
            e.as_ref()
                .ok()
                .and_then(|e| e.file_name().into_string().ok())
                .map(|n| !n.starts_with('.'))
                .unwrap_or(false)
        });
    }
    true
}


/// Process-global mutex serialising scratch-toolchain `npm install`
/// invocations. The scratch pkg.json is identical across slugs (vite +
/// plugin-react/vue + tsconfig-paths + sass-embedded), and concurrent
/// installs all hit `~/.npm` cache: npm's cache locking isn't robust
/// enough for our N-builds-at-once shape. Round-2 onboarding observed
/// transitive `ETARGET nanoid@3.3.12` errors during simultaneous
/// installs that disappeared when the same scratch dir's install ran
/// solo. Serialising trades parallelism for reliability; the per-call
/// cost stays small after the first install warms `~/.npm`. (The user-
/// repo install path in `install_deps` isn't serialised: pnpm and
/// yarn-Berry have their own content-addressed stores that handle
/// concurrency cleanly, and only npm benefits from this.)
fn scratch_install_mutex() -> &'static Mutex<()> {
    static MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    MUTEX.get_or_init(|| Mutex::new(()))
}

/// Where Statecraft keeps its own build tools for builds in the user's own
/// folder: `~/.statecraft/build-toolchains/<key>/`, one folder for each
/// distinct scratch `package.json`.
pub(crate) fn shared_toolchain_root() -> Result<PathBuf, ImportError> {
    crate::auth::state_dir()
        .map(|d| d.join("build-toolchains"))
        .map_err(|e| ImportError::plain("Couldn't find Statecraft's data folder", format!("{e:#}")))
}

/// The npm that installs Statecraft's own build tools: Vite, its plugins
/// and `build.extraPackages`. These are Statecraft's tools, not the
/// repository's, so the repository's package manager is never used, and no
/// npm is picked from the user's PATH when Statecraft carries its own:
///
/// - inside the desktop app, the npm beside the Node the app carries;
/// - otherwise the `npm` on PATH, which belongs to the Node Statecraft
///   itself runs on: the team server's image, or the Node a CLI on its own
///   was installed with.
pub(crate) fn statecraft_npm() -> PathBuf {
    match crate::local_stack::bundled_node_bin_dir() {
        Some(bin) if bin.join("npm").is_file() => bin.join("npm"),
        _ => PathBuf::from("npm"),
    }
}

/// The Corepack beside the Node the desktop app carries, when there is one.
fn statecraft_corepack() -> Option<PathBuf> {
    crate::local_stack::bundled_node_bin_dir()
        .map(|bin| bin.join("corepack"))
        .filter(|p| p.is_file())
}

/// Where the build tools for a scratch are installed.
#[derive(Debug, Clone, Copy)]
pub(crate) enum ToolchainHome<'a> {
    /// In the scratch's own `node_modules`. Used for the worker's clones
    /// and copies, which are Statecraft's own folders.
    InScratch,
    /// In a folder under this root, outside the user's folder. The scratch
    /// gets a `node_modules` link to it. Used for builds in the user's own
    /// folder, so no package is installed there.
    Shared(&'a Path),
}

/// The folder name for a toolchain: the start of the sha256 of its
/// `package.json`, so builds that need the same tools share one install.
fn toolchain_key(package_json: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(package_json.as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// A shared toolchain not used for this long is deleted.
const SHARED_TOOLCHAIN_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);
/// An install folder left this long by a stopped install is deleted.
const SHARED_TOOLCHAIN_STAGING_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Install the build toolchain (Vite, the framework plugin and
/// `build.extraPackages`) for `scratch`, and make it resolvable from the
/// scratch as `scratch/node_modules`.
///
/// Uses Statecraft's own npm ([`statecraft_npm`]) because the scratch is a
/// stand-alone tree with its own package.json: the enclosing repo's pnpm
/// workspaces or yarn linking must not engage. The user's components still
/// resolve their deps via Node's upward search into the repo's own
/// `node_modules/`.
///
/// With [`ToolchainHome::Shared`], the install runs in Statecraft's data
/// folder and the scratch gets only a link, so nothing is installed in the
/// user's folder.
async fn ensure_scratch_toolchain(
    scratch: &Path,
    // `build.extraPackages`. These are merged into the scratch
    // `package.json`, so a failure here is not necessarily ours (issue #263).
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
    home: ToolchainHome<'_>,
) -> Result<(), ImportError> {
    match home {
        ToolchainHome::InScratch => {
            // See `install_toolchain_in` for why the marker is compared.
            if toolchain_matches_marker(scratch) {
                return Ok(());
            }
            // Hold the mutex for the full duration of `npm install`; see the
            // doc comment on `scratch_install_mutex` for why.
            let _guard = scratch_install_mutex().lock().await;
            if toolchain_matches_marker(scratch) {
                return Ok(());
            }
            install_toolchain_in(scratch, extra_packages, registry).await
        }
        ToolchainHome::Shared(root) => ensure_shared_toolchain(scratch, root, extra_packages, registry).await,
    }
}

/// [`ToolchainHome::Shared`]: install the scratch's `package.json` into
/// `root/<key>/` unless that folder already holds it, then link
/// `scratch/node_modules` to its `node_modules`.
///
/// The install runs in a new folder under `root` and is renamed into place
/// only when it succeeds, so another build, or another Statecraft process,
/// never sees a half-installed toolchain.
async fn ensure_shared_toolchain(
    scratch: &Path,
    root: &Path,
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let io_error = |what: &str, e: std::io::Error| ImportError::plain(what.to_string(), e.to_string());
    let pkg = fs::read_to_string(scratch.join("package.json"))
        .map_err(|e| io_error("Couldn't read the scratch package.json", e))?;
    let dir = root.join(toolchain_key(&pkg));
    if !toolchain_matches_marker(&dir) {
        let _guard = scratch_install_mutex().lock().await;
        if !toolchain_matches_marker(&dir) {
            fs::create_dir_all(root).map_err(|e| io_error("Couldn't create Statecraft's build tools folder", e))?;
            let staging = root.join(format!(".installing-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(&staging).map_err(|e| io_error("Couldn't create Statecraft's build tools folder", e))?;
            fs::write(staging.join("package.json"), &pkg)
                .map_err(|e| io_error("Couldn't write the build tools package.json", e))?;
            install_toolchain_in(&staging, extra_packages, registry).await?;
            if toolchain_matches_marker(&dir) {
                // Another Statecraft process installed the same tools first.
                let _ = fs::remove_dir_all(&staging);
            } else {
                let _ = fs::remove_dir_all(&dir);
                fs::rename(&staging, &dir).map_err(|e| io_error("Couldn't move the build tools into place", e))?;
            }
        }
    }
    let _ = fs::write(dir.join(".last-used"), b"");
    prune_shared_toolchains(root, &dir);
    link_scratch_toolchain(scratch, &dir.join("node_modules"))
}

/// Point `scratch/node_modules` at `target`. A real `node_modules` folder an
/// older build installed in the scratch is removed first. The scratch is
/// Statecraft's own folder, so this removes nothing of the user's.
fn link_scratch_toolchain(scratch: &Path, target: &Path) -> Result<(), ImportError> {
    let link = scratch.join("node_modules");
    let failed = |e: std::io::Error| {
        ImportError::plain(
            "Couldn't link the build tools into the scratch",
            format!("{} -> {}: {e}", link.display(), target.display()),
        )
    };
    match fs::symlink_metadata(&link) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if fs::read_link(&link).ok().as_deref() == Some(target) {
                return Ok(());
            }
            fs::remove_file(&link).map_err(failed)?;
        }
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(&link).map_err(failed)?,
        Ok(_) => fs::remove_file(&link).map_err(failed)?,
        Err(_) => {}
    }
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, &link);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_dir(target, &link);
    made.map_err(failed)
}

/// Delete shared toolchains not used for [`SHARED_TOOLCHAIN_MAX_AGE`], and
/// install folders a stopped install left behind. `keep` is never deleted.
fn prune_shared_toolchains(root: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    let older_than = |path: &Path, age: std::time::Duration| {
        fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|elapsed| elapsed > age)
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let stale = if name.starts_with(".installing-") {
            older_than(&path, SHARED_TOOLCHAIN_STAGING_MAX_AGE)
        } else {
            let used = path.join(".last-used");
            if used.exists() {
                older_than(&used, SHARED_TOOLCHAIN_MAX_AGE)
            } else {
                older_than(&path, SHARED_TOOLCHAIN_MAX_AGE)
            }
        };
        if stale {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// Install the toolchain from `dir/package.json` into `dir/node_modules`,
/// with the auto-retries below, and stamp the marker when it succeeds.
///
/// The marker matters. A bare "does .bin/vite exist?" check missed the case
/// where the user flipped `tailwindMode: none → v4` via `live update`: the
/// next build wrote a new package.json with `@tailwindcss/vite` as a devDep,
/// but the cached node_modules from the pre-flip build was still there and
/// the install was skipped, making the build fail with `Cannot find package
/// '@tailwindcss/vite'` (caught smoke-testing the Plane fix, 2026-05). The
/// current package.json is compared against a marker file written after the
/// last successful install; equal → cached; differ → reinstall.
async fn install_toolchain_in(
    scratch: &Path,
    extra_packages: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    let output = run_scratch_npm_install(scratch, registry, false).await?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        // Auto-retry on ENOTEMPTY rmdir: npm hits this when a previous
        // install left behind directories that the new dep layout
        // expects empty (Affine round-7: previous round's `rxjs/dist/
        // cjs/internal/ajax` survived into a fresh install that wanted
        // to remove it). Recover by wiping `node_modules` +
        // `package-lock.json` and re-running once. Distinct from the
        // generic "transient install failure" hint we'd otherwise emit
        // because this one is deterministically fixable without user
        // action.
        if is_enotempty_rmdir(&stderr) {
            tracing::info!(
                "[scratch:{}] npm install hit ENOTEMPTY rmdir; wiping node_modules + lockfile and retrying once",
                scratch.display()
            );
            let _ = fs::remove_dir_all(scratch.join("node_modules"));
            let _ = fs::remove_file(scratch.join("package-lock.json"));
            let retry = run_scratch_npm_install(scratch, registry, false).await?;
            if retry.status.success() {
                let _ = write_toolchain_marker(scratch);
                return Ok(());
            }
            // Retry also failed. Fall through to the original error
            // path with the retry's stderr so the user sees the
            // most recent failure.
            let retry_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let retry_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            return Err(toolchain_install_error(
                scratch,
                retry.status.code(),
                &retry_stdout,
                &retry_stderr,
                ScratchRetryContext::AfterEnotempty,
                extra_packages,
            ));
        }
        // Auto-recover from npm's rollup-native `Invalid Version` arborist
        // bug by retrying the scratch toolchain install with pnpm (which
        // doesn't share npm's arborist resolver). The scratch
        // `package.json` is package-manager-agnostic: all plain semver
        // pins, no lockfile, so pnpm installs it cleanly and still
        // produces `node_modules/.bin/vite` (what `toolchain_matches_marker`
        // keys on). Mirrors the ENOTEMPTY wipe-and-retry above. No agent /
        // repo config can fix this signature (the scratch install is
        // hardcoded to npm), so the retry is the only recovery short of a
        // manual report.
        if is_npm_arborist_invalid_version(&stderr) {
            tracing::info!(
                "[scratch:{}] npm install hit the rollup-native Invalid Version bug; wiping node_modules + lockfiles and retrying once with pnpm",
                scratch.display()
            );
            let _ = fs::remove_dir_all(scratch.join("node_modules"));
            let _ = fs::remove_file(scratch.join("package-lock.json"));
            let _ = fs::remove_file(scratch.join("pnpm-lock.yaml"));
            let retry = run_scratch_pnpm_install(scratch, registry).await?;
            if retry.status.success() {
                let _ = write_toolchain_marker(scratch);
                return Ok(());
            }
            let retry_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let retry_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            return Err(toolchain_install_error(
                scratch,
                retry.status.code(),
                &retry_stdout,
                &retry_stderr,
                ScratchRetryContext::AfterNpmBugPnpm,
                extra_packages,
            ));
        }
        // Auto-retry on ETARGET ("No matching version found"): npm resolved a
        // pinned dependency against a stale or mid-propagation packument
        // cache, most often right after a fresh `vue` patch publish, where
        // the lockstep `@vue/compiler-*` siblings haven't propagated yet
        // (#177). The exact-version compiler pin makes this rare, but a
        // stale local cache can still miss a just-published exact version.
        // Wipe the lock (so npm re-resolves rather than trusting a lock that
        // pins the unfound version) and retry once with `--prefer-online` to
        // force fresh registry metadata. Unlike the arborist/ENOTEMPTY bugs
        // this is genuinely transient, so the retry frequently succeeds.
        if is_etarget(&stderr) {
            tracing::info!(
                "[scratch:{}] npm install hit ETARGET (stale/propagating packument); wiping lockfile and retrying once with --prefer-online",
                scratch.display()
            );
            let _ = fs::remove_file(scratch.join("package-lock.json"));
            let retry = run_scratch_npm_install(scratch, registry, true).await?;
            if retry.status.success() {
                let _ = write_toolchain_marker(scratch);
                return Ok(());
            }
            let retry_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let retry_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            return Err(toolchain_install_error(
                scratch,
                retry.status.code(),
                &retry_stdout,
                &retry_stderr,
                ScratchRetryContext::AfterEtarget,
                extra_packages,
            ));
        }
        return Err(toolchain_install_error(
            scratch,
            output.status.code(),
            &stdout,
            &stderr,
            ScratchRetryContext::None,
            extra_packages,
        ));
    }
    // Stamp the marker so the next build can short-circuit. Best-effort:
    // a failed stamp just means the next build re-checks via the slow
    // path (full `npm install`), which is still correct.
    let _ = write_toolchain_marker(scratch);
    Ok(())
}

/// Verify the engine's `host_peer_deps` exist in `<install_cwd>/node_modules/`.
///
/// Called after `install_deps` (the user's repo install) and before
/// `vite build`. The peers are packages whose lookup is anchored at
/// `install_cwd` rather than the scratch: for Macaron this includes
/// `@macaron-css/core` (user-declared, plus its transitive
/// `@vanilla-extract/css`) and `@babel/preset-typescript` (userland
/// peer the demo author has to add directly). A missing peer at this
/// stage means the user's `npm install` either failed silently or the
/// package isn't declared in their `package.json`; either way, surface
/// it now with a clean remediation rather than letting vite fail later
/// with a misleading engine-config error.
///
/// Returns `Ok(())` for engines with no `host_peer_deps` (the common
/// case: most engines resolve everything relative to their own plugin
/// location in the scratch).
fn verify_host_peer_deps(
    install_cwd: &Path,
    css_engine: Option<&crate::importer::css_engines::CssEngineSpec>,
) -> Result<(), ImportError> {
    let Some(engine) = css_engine else {
        return Ok(());
    };
    if engine.host_peer_deps.is_empty() {
        return Ok(());
    }
    let node_modules = install_cwd.join("node_modules");
    let mut missing: Vec<&'static str> = Vec::new();
    for &pkg in engine.host_peer_deps {
        // `package.json` presence is the canonical "this package is
        // installed" signal. Don't trust the directory alone: some
        // partial-install failure modes leave an empty dir behind.
        if !node_modules.join(pkg).join("package.json").exists() {
            missing.push(pkg);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let missing_list = missing
        .iter()
        .map(|p| format!("  • {p}"))
        .collect::<Vec<_>>()
        .join("\n");
    Err(ImportError {
        command: None,
        title: format!(
            "Your demo's install is missing {} peer{} for `--css-engine {}`",
            missing.len(),
            if missing.len() == 1 { "" } else { "s" },
            engine.id,
        ),
        detail: format!(
            "These packages must live in `{}/node_modules/` for the `{}` \
             build pipeline to work (the engine's plugin resolves them \
             relative to your demo, not Statecraft's scratch toolchain), \
             but they aren't there:\n\n{missing_list}\n\nThis usually \
             means your demo's `npm install` failed partway, or your \
             `package.json` doesn't declare every peer the engine needs.",
            install_cwd.display(),
            engine.id,
        ),
        suggestion: Some(format!(
            "Add the missing package{} to your demo's `package.json` (if \
             they aren't already there) and run `npm install` in `{}` \
             until it exits cleanly. Then re-trigger the Statecraft build. \
             If install keeps failing, check the install log for the real \
             error (Node/npm version mismatches, network blips, or \
             optional-dep edge cases are the usual culprits).",
            if missing.len() == 1 { "" } else { "s" },
            install_cwd.display(),
        )),
        log_path: None,
    })
}

/// Spawn the scratch-toolchain `npm install` and capture its output.
/// Extracted so the `ENOTEMPTY` retry path can re-run the exact same
/// command without duplicating the args.
async fn run_scratch_npm_install(
    scratch: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
    prefer_online: bool,
) -> Result<std::process::Output, ImportError> {
    // `--prefer-offline` (default) uses the local packument cache when
    // present, which is fast and correct for the warm case. `--prefer-online`
    // forces a fresh metadata fetch, used only by the ETARGET auto-retry,
    // where the cause is a stale-cache or mid-propagation view of a
    // just-published version (#177).
    let cache_pref = if prefer_online {
        "--prefer-online"
    } else {
        "--prefer-offline"
    };
    let mut cmd = Command::new(statecraft_npm());
    cmd.args([
        "install",
        cache_pref,
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
    ])
    .current_dir(scratch);
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn `npm install` for the build toolchain",
            format!("{e}"),
        )
    })
}

/// Spawn the scratch-toolchain install using pnpm instead of npm.
/// Used only as the auto-recovery path when the npm install hits the
/// rollup-native "Invalid Version" arborist bug (see
/// [`is_npm_arborist_invalid_version`]): pnpm doesn't share npm's
/// arborist resolver and installs the same scratch `package.json`
/// cleanly. Prefers `corepack pnpm` (matching the user-repo install path)
/// so we don't depend on a globally-installed pnpm shim.
///
/// Deliberately runs under the daemon's / container's Node (no
/// `node_manager` wrapping): like `run_scratch_npm_install`, this installs
/// Statecraft's own Vite toolchain, which only has to run under the
/// repo-pinned Node when `vite build` later executes. The install step
/// itself is Node-version-agnostic, the same seam as the npm scratch install.
async fn run_scratch_pnpm_install(
    scratch: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let mut cmd = if let Some(corepack) = statecraft_corepack() {
        let mut c = Command::new(corepack);
        c.arg("pnpm");
        c
    } else if corepack_available() {
        let mut c = Command::new("corepack");
        c.arg("pnpm");
        c
    } else {
        Command::new("pnpm")
    };
    // pnpm has no `--no-audit` / `--no-fund` (it neither audits nor solicits
    // funding by default), so the flag set is narrower than npm's. Mirrors
    // the user-repo pnpm branch in `run_install`.
    cmd.args(["install", "--prefer-offline", "--ignore-scripts"])
        .current_dir(scratch)
        // Stop Corepack blocking on stdin when it needs to download the
        // pnpm version: the daemon has no stdin to answer the prompt.
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn `pnpm install` for the build toolchain",
            format!("{e}"),
        )
    })
}

/// Re-run the repo install with pnpm after npm hit the npm 11 `ruleset`
/// resolver bug ([`is_npm11_ruleset_bug`]). The repro repo (`primer/react`,
/// lockfile-less, `packageManager: npm@11`) pins npm, so the hard part is
/// getting pnpm to run at all against that field (sibling issue #170's "This
/// project is configured to use npm" hard error).
///
/// The knob is the env var `COREPACK_ENABLE_STRICT=0`: pnpm's
/// `package-manager-strict` setting defaults to
/// `process.env.COREPACK_ENABLE_STRICT !== "0"`, so setting it to `0`
/// downgrades the hard error to a warning and lets pnpm install.
///
/// This prefers system `pnpm` over `corepack pnpm`, unlike
/// [`run_scratch_pnpm_install`]. Verified with pnpm 10.33 against an
/// npm@11-pinned package.json: `corepack pnpm` consumes
/// `COREPACK_ENABLE_STRICT` for its own pm-matching and its bundled pnpm still
/// hard-errors on the field, even with `COREPACK_ENABLE_PROJECT_SPEC=0`, while
/// system pnpm honours the var and installs cleanly. Corepack is a last resort
/// when no system pnpm is on PATH.
///
/// The strict-check bypass lives only here, in the auto-retry path. The
/// explicit `install.packageManager` override path is left untouched (#170 is
/// tracked separately).
///
/// Routes through `node_manager::build_command` so the repo's Node-version
/// pin is honoured, matching the primary install path in [`install_deps`].
async fn run_repo_pnpm_fallback_install(
    install_cwd: &Path,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let mut cmd = if system_pnpm_available() {
        crate::node_manager::build_command("pnpm", install_cwd)
    } else {
        // Best-effort fallback: corepack's bundled pnpm tends to ignore
        // COREPACK_ENABLE_STRICT (see doc above), but it's better than not
        // attempting the retry when no system pnpm exists.
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        c.arg("pnpm");
        c
    };
    cmd.current_dir(install_cwd)
        .args(["install", "--prefer-offline"])
        // pnpm's `package-manager-strict` defaults to
        // `COREPACK_ENABLE_STRICT !== "0"`; `0` turns the repo's npm-pinned
        // `packageManager` field from a hard error into a warning so the
        // fallback can run (#170 wall).
        .env("COREPACK_ENABLE_STRICT", "0")
        // For the corepack last-resort branch: ignore the field for version
        // selection and don't block on a download prompt (no-ops for system
        // pnpm).
        .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    if !run_install_scripts {
        cmd.arg("--ignore-scripts");
    }
    output_grouped(cmd, registry).await.map_err(|e| {
        ImportError::plain(
            "Couldn't spawn the pnpm fallback install",
            format!("{e}"),
        )
    })
}

/// Which (if any) auto-recovery the daemon already attempted before
/// giving up on the scratch-toolchain install. Threaded into
/// [`toolchain_install_error`] so the surfaced suggestion accurately
/// describes what's already been tried (and isn't worth the engineer's
/// time to redo).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScratchRetryContext {
    /// First failure: no auto-recovery attempted yet.
    None,
    /// Already wiped node_modules + lockfile and re-ran npm after an
    /// ENOTEMPTY rmdir error; this is the second npm failure.
    AfterEnotempty,
    /// Already auto-retried with pnpm after npm hit the rollup-native
    /// "Invalid Version" arborist bug; this is the pnpm failure.
    AfterNpmBugPnpm,
    /// Already wiped the lockfile and re-ran npm with `--prefer-online`
    /// after an ETARGET; this is the second (post-refresh) failure.
    AfterEtarget,
}

/// Compose the user-facing `ImportError` for a scratch-toolchain
/// install failure. Tailors the suggestion to the failure signature and
/// to which auto-recovery (if any) already ran, so the engineer / agent
/// isn't told to "try again" when retrying can't possibly help.
fn toolchain_install_error(
    scratch: &Path,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    retry_context: ScratchRetryContext,
    extra_packages: &std::collections::BTreeMap<String, String>,
) -> ImportError {
    let head_source = if !stderr.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let head: String = head_source.lines().take(8).collect::<Vec<_>>().join("\n");
    let log_path =
        write_install_log(scratch, scratch, "npm install (scratch toolchain)", stdout, stderr, "");

    // The rollup-native "Invalid Version" arborist bug is not transient and
    // is not fixable by any repo / agent config. The scratch toolchain
    // install is Statecraft's own, and it always starts with npm (the
    // user's `install.packageManager` governs only the repo install).
    // Give it a distinct, stable title and an explicit "don't retry, this is
    // ours" suggestion so the DS-import agent stops retrying and reports
    // accurately instead of mislabeling it as transient infrastructure.
    if is_npm_arborist_invalid_version(stderr) || retry_context == ScratchRetryContext::AfterNpmBugPnpm {
        let mut suggestion = String::from(
            "This is the known npm rollup-native `Invalid Version` bug (npm 11 / \
             Node 22+ arborist mis-resolving rollup's platform-specific optional \
             native packages) — hit while installing Statecraft's OWN Vite \
             toolchain, NOT your repo's dependencies. It is a Statecraft-side \
             toolchain issue: it cannot be fixed by editing your `statecraft.yaml` \
             (`install.packageManager` controls only your repo's install, not the \
             scratch toolchain). Retrying with the same config will fail \
             identically.",
        );
        if retry_context == ScratchRetryContext::AfterNpmBugPnpm {
            suggestion.push_str(
                "\n\nNote: the daemon already auto-retried this scratch install \
                 with pnpm (via Corepack) and it ALSO failed — so the recovery \
                 path is exhausted. Report this build log to Statecraft.",
            );
        } else {
            suggestion.push_str(
                "\n\nThe daemon normally auto-recovers this by retrying the scratch \
                 install with pnpm; if you're seeing this, that recovery didn't run \
                 or didn't apply. Report this build log to Statecraft.",
            );
        }
        return ImportError {
            command: None,
            title: "Build toolchain install hit npm's rollup-native bug".to_string(),
            detail: format!(
                "scratch-toolchain install exited {:?}\n\n{}",
                exit_code,
                head.trim_end(),
            ),
            suggestion: Some(suggestion),
            log_path,
        };
    }

    // ETARGET ("No matching version found") is a transient class, not the
    // permanent toolchain-bug class below, so it gets its own title and a
    // "this can clear on its own" suggestion. The daemon already auto-retried
    // once with `--prefer-online` (fresh metadata) before reaching here, so a
    // surviving ETARGET means either the registry is still mid-propagation
    // (wait and retry) or an explicit `--vue-version` was set to a version
    // that isn't actually published. Retrying is not wasted effort here:
    // once the registry settles, a re-run succeeds.
    if is_etarget(stderr) || retry_context == ScratchRetryContext::AfterEtarget {
        let suggestion = String::from(
            "npm couldn't find a pinned version on the registry (ETARGET / \"No \
             matching version found\") while installing Statecraft's OWN Vite \
             toolchain. This is usually TRANSIENT: a just-published package whose \
             metadata is still propagating through the registry / npm's cache. The \
             daemon already auto-retried once with refreshed metadata \
             (`--prefer-online`); if it still failed, either the registry is mid- \
             propagation — wait a few minutes and re-run, the same config WILL \
             succeed once it settles — or, if you set an explicit `--vue-version` / \
             `vueVersion:`, double-check it's a real published version (the default \
             is always valid). This is not a `statecraft.yaml` build-config problem.",
        );
        return ImportError {
            command: None,
            title: "Build toolchain install hit a transient registry error".to_string(),
            detail: format!(
                "scratch-toolchain install exited {:?} (npm ETARGET)\n\n{}",
                exit_code,
                head.trim_end(),
            ),
            suggestion: Some(suggestion),
            log_path,
        };
    }

    // ERESOLVE with `extraPackages` declared. The generic arm below says no
    // manifest change can fix a scratch-install failure, true when the
    // scratch `package.json` is entirely ours, and false the moment the author
    // declares `extraPackages`, because those entries are merged into that
    // very file, last, so they win (issue #263). `insub/shadcn-nuxt-starter`
    // pinned `unocss@0.61.5` against the `vite@7.3.6` we install beside it;
    // removing the entry fixed the build the generic text said was unfixable.
    // It matters more than a wording slip: `bundlerRunner.ts` reads the
    // generic title as "stop, do not touch proposed_config", so the DS-import
    // agent gave up on a one-line manifest edit. Hence a distinct title.
    if is_eresolve(stderr) && !extra_packages.is_empty() {
        let declared = extra_packages
            .iter()
            .map(|(name, range)| format!("`{name}: \"{range}\"`"))
            .collect::<Vec<_>>()
            .join(", ");
        return ImportError {
            command: None,
            title: "Build toolchain install hit a dependency conflict with your `extraPackages`"
                .to_string(),
            detail: format!(
                "scratch-toolchain install exited {:?} (npm ERESOLVE)\n\n{}",
                exit_code,
                head.trim_end(),
            ),
            suggestion: Some(format!(
                "npm couldn't reconcile peer dependencies while installing the build \
                 scratch. Your `build.extraPackages` entries ({declared}) are installed \
                 into that scratch alongside Statecraft's own Vite toolchain, so they \
                 are the likeliest cause — the conflict named in the stderr above will \
                 usually be one of them against our Vite. THIS IS FIXABLE FROM YOUR \
                 MANIFEST: widen or correct the offending range, or remove the entry \
                 if the package was only needed transitively. Re-running with the same \
                 config will fail identically."
            )),
            log_path,
        };
    }

    // The two claims below are only true when the scratch `package.json` is
    // entirely Statecraft's, i.e. when the author declared no
    // `extraPackages`. Stated unconditionally they told the author (and the
    // DS-import agent) to stop looking at the one file that could fix it.
    let mut suggestion = if extra_packages.is_empty() {
        String::from(
            "The bundler couldn't install its OWN Vite toolchain into the build scratch \
             dir — this is Statecraft's own toolchain (the scratch `package.json` is \
             all plain semver pins, install hardcoded to npm), NOT your repo's \
             dependencies. No `statecraft.yaml` / `proposed_config` change can fix it \
             (`install.packageManager` governs only the repo install), and re-running \
             with the same config will fail identically — genuine network blips here \
             are rare, so retrying just burns attempts. The stderr above usually \
             pinpoints the real cause; report this build log to Statecraft."
        )
    } else {
        String::from(
            "The bundler couldn't install the build scratch — Statecraft's own Vite \
             toolchain PLUS your `build.extraPackages` entries, which are merged into \
             the same `package.json`. This is NOT your repo's own dependency install \
             (`install.packageManager` governs only that one). Check the stderr above: \
             if it names one of your `extraPackages`, correct or remove that entry, \
             which is a manifest change and will change the outcome. If it names only \
             packages you did not declare, the failure is Statecraft's — re-running \
             with the same config will fail identically, so report this build log \
             rather than retrying."
        )
    };
    if retry_context == ScratchRetryContext::AfterEnotempty {
        suggestion.push_str(
            "\n\nNote: the daemon already auto-wiped the scratch `node_modules` + \
             `package-lock.json` after the first attempt's ENOTEMPTY error and \
             retried — this is the second failure, not the first."
        );
    }
    ImportError {
        command: None,
        title: "Build toolchain install failed".to_string(),
        detail: format!(
            "`npm install` in the scratch dir exited {:?}\n\n{}",
            exit_code,
            head.trim_end(),
        ),
        suggestion: Some(suggestion),
        log_path,
    }
}

/// True when the install stderr indicates an `ENOTEMPTY` from `rmdir`,
/// npm's "I tried to clean up a directory but it wasn't empty"
/// shape. Matching both the textual code and the `errno -66` form
/// because npm's logging style has shifted between versions.
fn is_enotempty_rmdir(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("enotempty") && (lower.contains("rmdir") || lower.contains("errno -66"))
}

/// True when the install stderr is an npm `ETARGET`, "No matching version
/// found for <pkg>@<range>". This is the transient registry-propagation /
/// stale-cache class (#177): the version exists on the registry but npm's
/// view (local cache or a mid-propagation mirror) hasn't caught up. Matched
/// on either the error code or the message text, since npm's wording has
/// shifted across versions.
fn is_etarget(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("etarget") || lower.contains("no matching version found")
}

/// True when the install stderr is an npm `ERESOLVE`, a peer-dependency
/// conflict npm couldn't reconcile. Unlike every other signature in this
/// file, an ERESOLVE in the scratch install can be the author's fault:
/// `build.extraPackages` entries are merged into the scratch `package.json`
/// last, so an entry pinned against the wrong major conflicts with the Vite
/// we install beside it (issue #263, `insub/shadcn-nuxt-starter`:
/// `unocss@0.61.5` against `vite@7.3.6`). Matched on the code and the message
/// text, since npm prints both.
fn is_eresolve(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("eresolve") || lower.contains("could not resolve dependency")
}

/// True when the install stderr is npm's rollup-native "Invalid Version"
/// arborist bug: npm 11 (and adjacent versions) on Node 22+ chokes
/// resolving rollup's platform-specific optional native packages
/// (`@rollup/rollup-<platform>`) and emits a bare `npm error Invalid
/// Version:` with an empty version string. pnpm/yarn don't share
/// arborist and install the same tree cleanly, so the scratch-toolchain
/// install auto-recovers by retrying with pnpm.
///
/// We require the `invalid version` text plus either an arborist/rollup
/// tell or the bare empty-version signature, so we don't misfire on
/// unrelated "invalid version" strings, notably the pnpm `catalog:`
/// protocol error, which we explicitly exclude.
///
/// The bare-empty-version branch matters because npm's default loglevel
/// routes the arborist/rollup stack to the debug log file, not stderr:
/// all stderr carries is `npm error Invalid Version:` with nothing after
/// the colon. semver only throws an empty-string `Invalid Version` on the
/// rollup-native `canDedupe` path, so the bare form is itself a sufficient
/// tell once `catalog:` is excluded.
fn is_npm_arborist_invalid_version(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    if !lower.contains("invalid version") {
        return false;
    }
    // Disjoint pnpm-only failure that also mentions "version"; never
    // treat it as the npm arborist bug.
    if lower.contains("catalog:") {
        return false;
    }
    if lower.contains("@rollup/rollup-")
        || lower.contains("arborist")
        || lower.contains("idealtree")
        || lower.contains("reify")
    {
        return true;
    }
    // Bare empty-version signature: a line whose remainder after
    // `invalid version:` is empty/whitespace. This is the form that
    // actually reaches stderr at npm's default loglevel: genuine
    // user-dep errors name the bad version after the colon.
    lower
        .lines()
        .filter_map(|line| line.split_once("invalid version:"))
        .any(|(_, rest)| rest.trim().is_empty())
}

/// True when stderr carries npm 11's `ruleset`-undefined arborist crash:
///
/// ```text
/// npm error Cannot read properties of undefined (reading 'ruleset')
/// ```
///
/// A second npm-11 resolver bug (distinct from the `Link.matches` null
/// crash classified in [`classify_install_error`] and the rollup-native
/// `Invalid Version` bug in [`is_npm_arborist_invalid_version`]) that
/// fires on lockfile-less repos pinning `packageManager: npm@11`. npm
/// exits non-zero before installing anything; pnpm/yarn don't share
/// arborist and resolve the same `package.json` cleanly. The repo
/// install auto-recovers by retrying with pnpm; see the retry branch in
/// [`install_deps`]. Single source of truth for the signature so the
/// classifier arm and the retry gate can't drift.
fn is_npm11_ruleset_bug(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("cannot read properties of undefined") && lower.contains("ruleset")
}

/// True when the cached scratch `node_modules` matches the
/// `package.json` we just wrote. Compared via a marker file containing
/// the package.json contents at last successful install: equality
/// means the install can be skipped. Returns false on any I/O error,
/// missing file, or content mismatch (all of which force a fresh
/// install, which is the safe direction).
fn toolchain_matches_marker(scratch: &Path) -> bool {
    if !scratch.join("node_modules/.bin/vite").exists() {
        return false;
    }
    let Ok(current) = fs::read_to_string(scratch.join("package.json")) else {
        return false;
    };
    let Ok(marker) = fs::read_to_string(scratch.join(".toolchain-pkg-json.cache")) else {
        return false;
    };
    current == marker
}

/// Write the marker file recording which `package.json` content the
/// current `node_modules` was installed from. Called only after a
/// successful `npm install`.
fn write_toolchain_marker(scratch: &Path) -> std::io::Result<()> {
    let pkg = fs::read_to_string(scratch.join("package.json"))?;
    fs::write(scratch.join(".toolchain-pkg-json.cache"), pkg)
}

/// Turn a [`crate::node_manager::NodeProblem`] into the build error.
/// `install_cwd` is the folder the build runs in, where the offered command
/// runs too.
pub(crate) fn node_problem_error(
    problem: &crate::node_manager::NodeProblem,
    install_cwd: &Path,
) -> ImportError {
    use crate::node_manager::NodeProblem;
    match problem {
        NodeProblem::NotInstalled(s) => {
            let install = s.manager.install_command(&s.version);
            ImportError {
                command: Some(crate::setup_command::node(install_cwd, s)),
                title: format!("Node {} is not installed", s.version),
                detail: format!(
                    "statecraft.yaml asks for Node {v} through {m}. {m} does not have Node {v} \
                     installed, and Statecraft does not install Node without asking.",
                    v = s.version,
                    m = s.manager.name(),
                ),
                suggestion: Some(format!("Run `{install}`, then build again.")),
                log_path: None,
            }
        }
        NodeProblem::ManagerUnavailable { setting, reason } => ImportError {
            command: None,
            title: format!("Statecraft cannot run {}", setting.manager.name()),
            detail: format!(
                "statecraft.yaml names {m} in `node.manager`, but {m} cannot be run: {reason}.",
                m = setting.manager.name(),
            ),
            suggestion: Some(format!(
                "Install {m}, or change `node.manager` in statecraft.yaml to the version manager you use.",
                m = setting.manager.name(),
            )),
            log_path: None,
        },
        NodeProblem::RunningDiffers { version, running } => ImportError {
            command: None,
            title: format!("Node {version} is not the Node on PATH"),
            detail: format!(
                "statecraft.yaml `node.version` asks for Node {version}. The `node` on PATH is \
                 Node {running}. With no `node.manager`, Statecraft builds with the Node on PATH \
                 and does not switch or install Node."
            ),
            suggestion: Some(format!(
                "Make Node {version} the `node` on PATH, or change `node.version` in \
                 statecraft.yaml. To have a version manager run Node {version}, add \
                 `manager: nvm`, `fnm` or `volta` to the `node:` block."
            )),
            log_path: None,
        },
    }
}

#[cfg(test)]
mod node_problem_error_tests {
    use super::*;
    use crate::node_manager::{NodeProblem, NodeSetting, VersionManager};

    #[test]
    fn missing_version_names_the_install_command() {
        let err = node_problem_error(
            &NodeProblem::NotInstalled(NodeSetting {
                manager: VersionManager::Fnm,
                version: "22.12.0".into(),
            }),
            Path::new("/repo"),
        );
        assert_eq!(err.title, "Node 22.12.0 is not installed");
        assert_eq!(err.suggestion.as_deref(), Some("Run `fnm install 22.12.0`, then build again."));
        // The same command is offered to run, in the build's folder.
        let offered = err.command.expect("offers the command");
        assert_eq!(offered.command, "fnm install 22.12.0");
        assert_eq!(offered.cwd, Path::new("/repo"));
        assert_eq!(offered.source, crate::setup_command::SetupCommandSource::NodeVersionManager);
    }

    #[test]
    fn node_block_without_manager_names_both_versions() {
        let err = node_problem_error(
            &NodeProblem::RunningDiffers { version: "22.12.0".into(), running: "20.11.1".into() },
            Path::new("/repo"),
        );
        assert!(err.command.is_none(), "nothing is installed or switched");
        assert_eq!(err.title, "Node 22.12.0 is not the Node on PATH");
        assert!(err.detail.contains("Node 20.11.1"), "{}", err.detail);
        assert!(err.suggestion.unwrap().contains("change `node.version`"));
    }
}

/// Pre-flight Node-version gate, run once per build before the install
/// dispatch, so it covers every install mode: default install, custom
/// `installCommand`, `--skip-install`, and the shortcut for an already
/// populated `node_modules`. The wrapped `vite build` and workspace-build
/// spawns downstream need the right Node in all of those branches.
///
/// See [`crate::node_manager::choose_node`]. Only the `node:` block of
/// statecraft.yaml is read: without one, the running Node is used. With one,
/// the running Node is used when it is that version. Otherwise the block's
/// manager runs its exact version, if that version is installed. Every other
/// case stops the build with a message naming what to do. Nothing here
/// installs Node.
async fn preflight_node_pin(
    install_cwd: &Path,
    repo_bundler: bool,
) -> Result<(), ImportError> {
    let setting = match crate::node_manager::choose_node_for(install_cwd) {
        Ok(crate::node_manager::NodeChoice::Running) => return Ok(()),
        Ok(crate::node_manager::NodeChoice::Manager(s)) => s,
        Err(problem) => return Err(node_problem_error(&problem, install_cwd)),
    };
    // The `node:` version is what the build runs under. With the repo's own
    // bundler, only Statecraft's build driver has a floor of its own. The
    // built-in bundler uses Vite 7, which has a higher floor.
    let floor = if repo_bundler {
        crate::node_manager::check_pin_runs_driver(&setting.version)
    } else {
        crate::node_manager::check_pin_runs_vite(&setting.version)
    };
    if let Err(reason) = floor {
        return Err(ImportError {
            command: None,
            title: "Node version too old for the bundler".to_string(),
            detail: format!("{reason}.\n\nSource: statecraft.yaml `node.version`"),
            suggestion: Some(if repo_bundler {
                "Set `node.version` in statecraft.yaml to Node 20 or later.".to_string()
            } else {
                "Set `node.version` in statecraft.yaml to Node 20.19 or later, or 22.12 or later. \
                 Statecraft's bundler runs under the same Node."
                    .to_string()
            }),
            log_path: None,
        });
    }
    tracing::info!(
        "Building with Node {} through {}, from statecraft.yaml `node:`.",
        setting.version,
        setting.manager.name(),
    );
    Ok(())
}

/// Parse the major version from `yarn --version` stdout (`"1.22.19"` → `1`,
/// `"3.6.4"` → `3`). Takes the first non-empty line; `None` when unparseable.
fn parse_yarn_major(version_output: &str) -> Option<u32> {
    let line = version_output
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    line.split('.').next()?.parse::<u32>().ok()
}

/// Ask the actual yarn binary its major version, invoked exactly the way the
/// install will (Corepack vs direct, from `install_cwd`, with the same
/// download-prompt suppression). This is the "ask, don't guess" replacement for
/// the old lockfile-header / `.yarnrc.yml` heuristics (#179 A2): only Yarn 1
/// (Classic) both needs and accepts `--ignore-optional`; Yarn 2+ (Berry)
/// rejects it. A lockfile or repo marker can lie about which yarn actually
/// runs (neo-brutalism ships a v1-format lockfile but the installed yarn is
/// Berry); only the binary itself can't. Returns `None` when yarn can't be run
/// or its output is unparseable; callers treat that as "unknown, add no
/// Classic-only flags", so the install then fails for the real reason (e.g.
/// yarn-not-on-PATH) rather than on a bogus flag.
///
/// **`pinned` is not optional context, it is the answer.** Issue #294 pins
/// yarn classic for a v1 lockfile, and the install then runs
/// `corepack yarn@1.22.22`. Asking a bare `corepack yarn` its version resolves
/// through the Last Known Good file instead — the exact Berry 3.8.3 the pin
/// exists to displace — so the probe reported 3 for an install about to run 1,
/// which skips `--ignore-optional` and `--pure-lockfile` and passes
/// `--mode=skip-build` to a binary that rejects it. The pin *is* the version
/// that will run, so it is read directly; the binary is only asked when nothing
/// pinned one, and a pin we cannot parse falls through to asking that pin.
async fn yarn_major_version(
    install_cwd: &Path,
    corepack: bool,
    pinned: Option<&str>,
) -> Option<u32> {
    if let Some(major) = pinned.and_then(parse_yarn_major) {
        return Some(major);
    }
    let mut cmd = if corepack {
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        // Same spec the install will use, so the two cannot disagree.
        match pinned {
            Some(v) => c.arg(format!("yarn@{v}")),
            None => c.arg("yarn"),
        };
        c
    } else {
        crate::node_manager::build_command("yarn", install_cwd)
    };
    cmd.arg("--version")
        .current_dir(install_cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    let output = cmd.output().await.ok()?;
    if !output.status.success() {
        return None;
    }
    parse_yarn_major(&String::from_utf8_lossy(&output.stdout))
}

/// Bound on the pre-install toolchain probe. The probe runs the same package
/// manager the install is about to run, so through a cold corepack shim it can
/// trigger a download: work the install would do anyway, just moved earlier.
/// It is still bounded, because a diagnostic must never be the thing that hangs
/// a build.
const TOOLCHAIN_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

const TOOLCHAIN_PROBE_SCRIPT: &str = r#"
b=$(command -v __PM__ 2>/dev/null || true)
printf 'bin=%s\n' "$b"
if [ -n "$b" ]; then printf 'real=%s\n' "$(readlink -f "$b" 2>/dev/null || echo "$b")"; fi
printf 'version=%s\n' "$(__PM__ --version 2>/dev/null | tail -1)"
"#;

/// Read corepack's Last Known Good file, which decides which package-manager
/// version runs when a repo pins none.
///
/// Corepack resolves in three steps: this file if it exists, then its own
/// bundled default if `COREPACK_DEFAULT_TO_LATEST=0`, then whatever the npm
/// registry currently calls `latest`. Step one never re-checks, so a version
/// cached once stays pinned indefinitely. One machine ran a pnpm build with a
/// crashing `doFetchToStore` for eleven weeks after it had been superseded.
///
/// This only reads the file. Editing it would change the package manager for
/// every other project on the machine, and concurrent builds are not serialised
/// against each other.
fn corepack_last_known_good() -> Option<String> {
    let base = std::env::var_os("COREPACK_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".cache").join("node").join("corepack"))
        })?;
    let raw = fs::read_to_string(base.join("lastKnownGood.json")).ok()?;
    // Collapse to one line: this lands in a log header.
    Some(raw.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// Answer "which package-manager build is about to run, and who chose it?"
/// before running it.
///
/// Nothing used to record this. The name (`pnpm`) comes from the lockfile, but
/// the version behind that name is corepack's business, and until a build
/// crashed inside pnpm's own code the only trace of which version had run was a
/// path buried in a stack frame. The most useful line here is the resolved
/// path: a corepack shim and a real binary of the same name behave very
/// differently when the version is wrong, and they routinely sit one PATH entry
/// apart.
///
/// Resolution goes through `build_sh_command` so the PATH assembly matches the
/// one the install will use. The daemon's own PATH answers a different question
/// whenever the repo pins a Node version. Best-effort throughout: every failure
/// degrades to a shorter string rather than an error.
async fn probe_toolchain_provenance(bin: &str, install_cwd: &Path) -> String {
    let mut out = String::new();
    // `bin` is a fixed binary name from `PackageManager::binary()`, or a token
    // the caller has already checked against that set, never a user string.
    let script = TOOLCHAIN_PROBE_SCRIPT.replace("__PM__", bin);
    let mut cmd = crate::node_manager::build_sh_command(&script, install_cwd);
    cmd.current_dir(install_cwd)
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    let probed = tokio::time::timeout(TOOLCHAIN_PROBE_TIMEOUT, cmd.output())
        .await
        .ok()
        .and_then(|r| r.ok());

    let (mut resolved, mut real, mut version) = (String::new(), String::new(), String::new());
    if let Some(o) = probed {
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            if let Some(v) = line.strip_prefix("bin=") {
                resolved = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("real=") {
                real = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("version=") {
                version = v.trim().to_string();
            }
        }
    }

    if version.is_empty() {
        out.push_str(&format!("{bin} (version probe failed)\n"));
    } else {
        out.push_str(&format!("{bin} {version}\n"));
    }
    if !resolved.is_empty() {
        out.push_str(&format!("  resolved: {resolved}\n"));
    }
    if !real.is_empty() && real != resolved {
        out.push_str(&format!("  -> {real}\n"));
    }
    // A corepack shim takes its version from the Last Known Good file rather
    // than from the binary on disk, so this one bit decides where to look when
    // the version is wrong.
    if real.contains("corepack") || resolved.contains("corepack") {
        out.push_str("  (corepack shim — the version above comes from corepack, not this file)\n");
        if let Some(lkg) = corepack_last_known_good() {
            out.push_str(&format!("  corepack lastKnownGood.json: {lkg}\n"));
        }
    }
    out
}

/// The package-manager version the daemon falls back to when the one the
/// environment chose turns out to be a broken build (see
/// [`is_package_manager_internal_crash`]).
///
/// Deliberately not required to match the worker image's corepack pin. This is
/// only a retry target, and coupling the two would invent a sync burden with no
/// payoff. The versions here are exact rather than ranges: an exact spec
/// resolves out of corepack's on-disk cache, while a range re-hits the
/// registry on every retry and so defeats the point on the machine least
/// likely to have a healthy network.
const KNOWN_GOOD_PNPM: &str = "11.23.0";
const KNOWN_GOOD_YARN: &str = "4.18.0";

fn known_good_version(pm: PackageManager) -> Option<&'static str> {
    match pm {
        PackageManager::Pnpm => Some(KNOWN_GOOD_PNPM),
        PackageManager::Yarn => Some(KNOWN_GOOD_YARN),
        // npm ships with Node, so there is no separate version for corepack to
        // have chosen badly; its own crash signatures already have dedicated
        // handling (`is_npm_arborist_invalid_version`, `is_npm11_ruleset_bug`).
        // bun is a single static binary with no corepack path at all.
        PackageManager::Npm | PackageManager::Bun => None,
    }
}

/// Does this output show the package manager crashing inside its own code,
/// as opposed to reporting a problem with the repo?
///
/// The two need opposite responses. A repo problem is fixed by changing the
/// repo or the config; a broken package-manager build is fixed only by running
/// a different version, and re-running or changing config will not get past it.
/// A design-system import once burned its whole attempt budget on the latter
/// while being told to try lockfile flags.
///
/// Three gates, in order of signal strength:
///
/// 1. **A diagnostic code means it did not crash.** A package manager that got
///    far enough to classify a failure emits `ERR_PNPM_*` or a lifecycle marker
///    instead of a stack trace. These never accompany an uncaught throw and are
///    the higher-confidence branch, so they win outright. They are also the
///    false-positive guard: a repo's own postinstall script can throw an
///    identical `TypeError`, but both pnpm and npm always label a lifecycle
///    failure as one.
/// 2. **A JavaScript runtime-error marker** must be present.
/// 3. **The topmost stack frame** must sit inside a package-manager
///    distribution. This gate does most of the work: a dependency's install
///    script that throws has its top frame in the script, with package-manager
///    frames only further down, if at all.
///
/// npm's own `node_modules/npm/lib` and `@npmcli/arborist` paths are
/// deliberately absent from the frame list. Those crashes have narrower
/// predicates with better advice, and matching them here would let this steal
/// their classification depending on arm ordering.
fn is_package_manager_internal_crash(output: &str) -> bool {
    let lower = output.to_lowercase();

    // Gate 1: a classified failure rather than a crash.
    const DIAGNOSED: &[&str] = &[
        "err_pnpm_",
        "elifecycle",
        "err_pnpm_prepare_package",
        "failed to run \"postinstall\"",
        "failed to run \"prepare\"",
        "`postinstall` script",
        "`prepare` script",
        "command failed with exit code",
    ];
    if DIAGNOSED.iter().any(|m| lower.contains(m)) {
        return false;
    }

    // Gate 2: an uncaught JavaScript throw.
    const RUNTIME_ERRORS: &[&str] = &[
        "typeerror",
        "cannot destructure property",
        "cannot read properties of undefined",
        "cannot read properties of null",
        "is not a function",
    ];
    if !RUNTIME_ERRORS.iter().any(|m| lower.contains(m)) {
        return false;
    }

    // Gate 3: the topmost frame is inside the package manager itself.
    output
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("at "))
        .is_some_and(frame_is_package_manager_dist)
}

/// A crash inside the package manager's content-addressable store, rather
/// than a broken build of the package manager itself.
///
/// The two look identical to [`is_package_manager_internal_crash`]: an
/// uncaught JS throw with its top frame in the manager's own dist, but they
/// have opposite remedies, and the generic advice ("your machine has cached a
/// broken build; pin a version") is actively wrong here. Two design-system
/// imports followed it and reported a broken `pnpm@11.24.0` to the user; the
/// real cause was a corrupt `~/Library/pnpm/store/v11/index.db`, the pinned
/// retry to `11.23.0` failed at the identical line, and every version would
/// have. The store is shared by every project on the machine, so the failure
/// follows the user around until someone names it.
///
/// Deliberately narrow: the message must name the store-fetch path and read
/// like a missing entry. A broad "mentions the store" match would swallow
/// genuine package-manager bugs whose stack happens to pass through it.
fn is_package_manager_store_corruption(output: &str) -> bool {
    let lower = output.to_lowercase();
    if !is_package_manager_internal_crash(output) {
        return false;
    }
    // pnpm's store-write path. `doFetchToStore` destructures the index entry it
    // just read back; an entry the index cannot supply is `undefined`.
    lower.contains("dofetchtostore")
        || (lower.contains("index.db") && lower.contains("undefined"))
}

/// Is this stack frame inside a package manager's own distribution?
fn frame_is_package_manager_dist(frame: &str) -> bool {
    let f = frame.to_lowercase();
    // Corepack-managed installs of any manager, any version:
    //   …/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs
    f.contains("/corepack/v")
        // A pnpm installed as a dependency, or Homebrew's layout.
        || f.contains("/node_modules/pnpm/dist/")
        || f.contains("/libexec/dist/pnpm.")
        // Yarn Berry ships as a checked-in release; Classic as lib/cli.js.
        || f.contains("/.yarn/releases/yarn-")
        || f.contains("/yarn/lib/cli.js")
}

/// What the working tree looked like before the install, so anything the
/// install wrote can be named afterwards.
///
/// Issue #294. `LockfileGuard` restores `LOCKFILE_NAMES` and nothing else, and
/// a package manager writes more than a lockfile: Yarn Berry reordered
/// `package.json`'s `bin:` keys, chmod'd `tailwind/migrate-tokens-v2.js` to
/// 755, and created `.yarnrc.yml` and `.yarn/cache/` in two real repos, on
/// every build. Widening `LOCKFILE_NAMES` would be a guess at a list;
/// `git status --porcelain` is exact and open-ended, which is what a promise
/// not to modify someone's repo needs.
///
/// **Reports rather than restores.** Putting an arbitrary tracked file back is
/// a much bigger promise than putting a lockfile back — a repo's own
/// `postinstall` may legitimately generate into the tree, and
/// `install.runInstallScripts` exists to let it. Naming what changed lets the
/// author decide; silently modifying their checkout is the failure we least
/// want, and until now nothing said it had happened.
pub(crate) struct RepoWriteProbe {
    repo_root: PathBuf,
    /// `None` when this is not a git checkout, or `git` is not on PATH. Both
    /// are ordinary and both mean the probe stays quiet.
    before: Option<std::collections::BTreeSet<String>>,
    /// When the probe started. A file changed after this was written while
    /// the probe ran.
    started: std::time::SystemTime,
}

impl RepoWriteProbe {
    pub(crate) fn capture(repo_root: &Path) -> Self {
        Self {
            repo_root: repo_root.to_path_buf(),
            before: git_dirty_paths(repo_root),
            started: std::time::SystemTime::now(),
        }
    }

    /// Files new or changed since the probe started, sorted, as paths from
    /// the top of the git checkout, or from the repo root outside one.
    /// Includes files that git ignores, which `git status` does not show,
    /// such as the `dist.zip` an archiver plugin writes. Also includes paths
    /// git now calls dirty, which covers deleted files.
    ///
    /// Leaves out `node_modules`, `.git` and Statecraft's own `.statecraft*`
    /// folders, which hold the build folder.
    pub(crate) fn written_since_start(&self) -> Vec<String> {
        let top = git_top_level(&self.repo_root).unwrap_or_else(|| self.repo_root.clone());
        let mut out: BTreeSet<String> = files_changed_since(&top, self.started).into_iter().collect();
        out.extend(self.newly_dirty());
        out.into_iter().collect()
    }

    /// Paths dirty now that were clean before, sorted. Empty when the probe
    /// could not run at either end.
    fn newly_dirty(&self) -> Vec<String> {
        let (Some(before), Some(after)) = (&self.before, git_dirty_paths(&self.repo_root)) else {
            return Vec::new();
        };
        after.difference(before).cloned().collect()
    }
}

/// At most this many files are looked at when listing what a build wrote,
/// so a very large checkout cannot slow every build down.
const REPO_WALK_MAX_FILES: usize = 200_000;

/// The top folder of the git checkout that holds `dir`.
fn git_top_level(dir: &Path) -> Option<PathBuf> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!top.is_empty()).then(|| PathBuf::from(top))
}

/// Files under `root` changed at or after `since`, as `/`-separated paths
/// from `root`. Does not follow links. Skips `node_modules`, `.git` and
/// folders whose names start with `.statecraft`.
fn files_changed_since(root: &Path, since: std::time::SystemTime) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > REPO_WALK_MAX_FILES {
                return out;
            }
            let Ok(kind) = entry.file_type() else { continue };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_dir() {
                if name != "node_modules" && name != ".git" && !name.starts_with(".statecraft") {
                    stack.push(entry.path());
                }
                continue;
            }
            let changed = entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t >= since);
            if changed {
                if let Ok(rel) = entry.path().strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    out
}

/// At most this many paths in one warning message. Enough to name the fault
/// without pasting a monorepo's whole `.yarn/cache`.
const REPO_WRITE_REPORT_MAX: usize = 10;

/// Every path `git status --porcelain` calls dirty, tracked or not.
///
/// `-z` because a path with a space or a quote in it is otherwise re-encoded by
/// git and would not compare equal between the two calls.
///
/// `node_modules` is excluded: it is the one thing an install is *supposed* to
/// write, and a repo that does not gitignore it would otherwise be told off on
/// its first build for the install working.
fn git_dirty_paths(repo_root: &Path) -> Option<std::collections::BTreeSet<String>> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["status", "--porcelain", "-z", "--untracked-files=normal"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None; // not a git checkout
    }
    Some(parse_git_status_z(&String::from_utf8_lossy(&out.stdout)))
}

/// The dirty paths in one `git status --porcelain -z` output.
///
/// An entry is `XY <path>`. A rename or copy emits a SECOND, NUL-separated
/// entry holding the source path with no status prefix — so the records have to
/// be consumed **in order**, and the source dropped by position rather than by
/// recognising it. Testing each record independently for "does it have a status
/// prefix?" is what the first version did, and a source path whose third byte
/// happens to be a space (`ab cd/x.js`) passes that test: it was then reported
/// as `cd/x.js`, a file that does not exist, inside a warning whose whole value
/// is naming real files.
///
/// The destination is kept and the source dropped, because the destination is
/// the file that now exists.
fn parse_git_status_z(stdout: &str) -> std::collections::BTreeSet<String> {
    let mut out = std::collections::BTreeSet::new();
    let mut entries = stdout.split('\0');
    while let Some(entry) = entries.next() {
        let Some((status, path)) = git_status_entry(entry) else {
            continue;
        };
        if status.bytes().any(|b| b == b'R' || b == b'C') {
            entries.next(); // the source path, in its own record
        }
        if path == "node_modules/" || path.starts_with("node_modules/") {
            continue;
        }
        out.insert(path.to_string());
    }
    out
}

/// The `XY` status and the path out of one `-z` status entry, or `None` if this
/// record is not an entry. Uses `get` rather than a slice so a path whose
/// fourth byte is mid-codepoint cannot panic.
fn git_status_entry(entry: &str) -> Option<(&str, &str)> {
    let bytes = entry.as_bytes();
    if bytes.len() <= 3 || bytes[2] != b' ' {
        return None;
    }
    Some((entry.get(..2)?, entry.get(3..)?))
}

/// Report the files the install wrote into the repo, if any.
/// The paths in a repo-write warning: at most `REPO_WRITE_REPORT_MAX`, then a
/// count of the rest.
fn repo_write_list(paths: &[String]) -> String {
    let named: Vec<String> = paths.iter().take(REPO_WRITE_REPORT_MAX).cloned().collect();
    let more = paths.len().saturating_sub(named.len());
    if more > 0 {
        format!("{}, +{more} more", named.join(", "))
    } else {
        named.join(", ")
    }
}

/// A warning when the build wrote into the repo. Statecraft writes only to
/// its scratch folder, so the repo's own plugins wrote these files, such as a
/// plugin that generates `.d.ts` files or one that zips the build output.
/// `plugins` are the names of the plugins from the user's config that the
/// build ran, as the build driver reported them.
pub(crate) fn build_repo_write_warning(probe: &RepoWriteProbe, plugins: &[String]) -> Option<BuildWarning> {
    let paths = probe.written_since_start();
    if paths.is_empty() {
        return None;
    }
    let which = if plugins.is_empty() {
        "If that plugin is only needed by the app, add its name to `build.pluginFilter.exclude` in \
         statecraft.yaml."
            .to_string()
    } else {
        format!(
            "The build ran these plugins from your config: {}. Add the one that wrote the files to \
             `build.pluginFilter.exclude` in statecraft.yaml.",
            plugins.join(", "),
        )
    };
    Some(BuildWarning::new(
        "repo_modified_by_build",
        format!(
            "The build wrote {} path(s) into your repo: {}. Statecraft writes only to its \
             own build folder, so one of the repo's plugins wrote them. {which}",
            paths.len(),
            repo_write_list(&paths),
        ),
    ))
}

/// A warning when the dev server wrote into the repo during start-up.
pub(crate) fn dev_server_repo_write_warning(probe: &RepoWriteProbe, plugins: &[String]) -> Option<BuildWarning> {
    let paths = probe.written_since_start();
    if paths.is_empty() {
        return None;
    }
    let which = if plugins.is_empty() {
        "If that plugin is only needed by the app, add its name to `build.pluginFilter.exclude` in \
         statecraft.yaml."
            .to_string()
    } else {
        format!(
            "The dev server ran these plugins from your config: {}. Add the one that wrote the files to \
             `build.pluginFilter.exclude` in statecraft.yaml.",
            plugins.join(", "),
        )
    };
    Some(BuildWarning::new(
        "repo_modified_by_dev_server",
        format!(
            "The dev server wrote {} path(s) into your repo: {}. Statecraft writes only to its \
             own build folder, so one of the repo's plugins wrote them. {which}",
            paths.len(),
            repo_write_list(&paths),
        ),
    ))
}

fn repo_write_warning(probe: &RepoWriteProbe) -> Option<BuildWarning> {
    let paths = probe.newly_dirty();
    if paths.is_empty() {
        return None;
    }
    let list = repo_write_list(&paths);
    Some(BuildWarning::new(
        "repo_modified_by_install",
        format!(
            "The install wrote {} path(s) into your repo: {list}. Statecraft does not \
             modify the repo it builds, so this is either the package manager making \
             itself at home — Yarn Berry against a v1 lockfile writes `.yarnrc.yml` and \
             `.yarn/`, and reorders `package.json` — or one of the repo's own install \
             scripts. Lockfiles are captured and restored; nothing else is, so these \
             files are as the install left them. If it is the package manager, pinning \
             it with `\"packageManager\": \"<pm>@<version>\"` in `package.json` is the \
             durable fix, and both corepack and this build read it.",
            paths.len(),
        ),
    ))
}

/// Re-run the repo install with an explicitly pinned package-manager version,
/// after the one the environment chose crashed inside its own code.
///
/// `corepack <pm>@<version>` is the only form immune to a poisoned Last Known
/// Good file: an explicit command-line spec outranks both that file and the
/// repo's `packageManager` field in corepack's resolution order. No environment
/// variable achieves this: `COREPACK_DEFAULT_TO_LATEST=0` governs a later step
/// and cannot dislodge a cached version.
///
/// Deliberately does not touch `node_modules` or any lockfile. The npm-11
/// retry wipes both, but only because lockfile-lessness is that bug's
/// precondition; this signature says nothing at all about the state of the
/// repo, and a wipe would turn a recoverable crash into a missing-lockfile
/// failure for every repo installing with `--frozen-lockfile`.
async fn run_pinned_pm_install(
    install_cwd: &Path,
    pm: PackageManager,
    version: &str,
    run_install_scripts: bool,
    // The retry must install from the same registries the first attempt did,
    // or a recovery path silently resolves from somewhere else (issue #278).
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<std::process::Output, ImportError> {
    let bin = pm.binary();
    let mut cmd = crate::node_manager::build_command("corepack", install_cwd);
    cmd.arg(format!("{bin}@{version}"))
        .arg("install")
        .current_dir(install_cwd)
        // Same rationale as `run_repo_pnpm_fallback_install`: a repo whose
        // `packageManager` field names something else must not turn the retry
        // into a hard error, and nothing can answer a download prompt.
        .env("COREPACK_ENABLE_STRICT", "0")
        .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    if pm == PackageManager::Pnpm {
        cmd.args([
            "--prefer-offline",
            "--config.confirm-modules-purge=false",
            "--config.strict-dep-builds=false",
            // Same rationale as `install_deps` (issue #287), and it matters
            // more here: this retry exists because the package manager already
            // crashed once, and letting the repo's `packageManager` pin re-fetch
            // is one of the ways it does that.
            "--config.manage-package-manager-versions=false",
        ]);
    }
    // Outside the pnpm block on purpose. The retry must install from the same
    // registries the first attempt did whichever manager it is: an npm repo
    // with a scope redirect would otherwise resolve `@scope` from the repo's
    // own `.npmrc` again and fail with an auth error that masks the crash this
    // retry exists to recover from.
    for flag in registry_flags(npm_registries, pm) {
        cmd.arg(flag);
    }
    for (k, v) in registry_env(npm_registries, pm) {
        cmd.env(k, v);
    }
    if !run_install_scripts {
        cmd.arg("--ignore-scripts");
    }
    output_grouped_with_timeout(cmd, registry, Some(INSTALL_TIMEOUT))
        .await
        .map_err(|e| {
            ImportError::plain(
                "Couldn't spawn the pinned package-manager retry install",
                format!("{e}"),
            )
        })
}

/// Write a shim that makes a bare `<pm>` resolve to a pinned version, and
/// return the directory to put in front of PATH.
///
/// Needed because a custom `installCommand` is an opaque shell string that may
/// name its package manager any number of times, with flags we must not
/// disturb (`pnpm install --filter x... && pnpm -F y build`). Substituting a
/// binary is impossible there; substituting what the name resolves to is not.
fn write_pm_pin_shim(scratch: &Path, pm: &str, version: &str) -> Option<PathBuf> {
    let dir = scratch.join("pm-pin");
    fs::create_dir_all(&dir).ok()?;
    let shim = dir.join(pm);
    fs::write(
        &shim,
        format!("#!/bin/sh\nexec corepack {pm}@{version} \"$@\"\n"),
    )
    .ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).ok()?;
    }
    Some(dir)
}

/// Lockfiles a package manager rewrites as a side effect of installing.
///
/// `bun.lockb` is binary and `bun.lock` is its text form; both are listed
/// because which one a repo carries depends on the bun version that wrote it.
const LOCKFILE_NAMES: &[&str] = &[
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "bun.lock",
];

/// Preserve the repo's lockfiles across an install.
///
/// Statecraft must not modify the repo it builds, and installing is the one
/// step that does. A package manager treats the lockfile as its output, so
/// `npm install` in a brownfield checkout leaves a diff behind whether or not
/// anyone asked. Measured on `baserow`: the manifest's own
/// `npm install --ignore-scripts --legacy-peer-deps` rewrote the repo's
/// `yarn.lock` by 2,037 insertions / 4,166 deletions (npm 7+ keeps a yarn.lock
/// in sync with its own resolution) and dropped a `package-lock.json` beside
/// it, on every build. Someone who never ran an install could then commit a
/// corrupted dependency graph.
///
/// Flags do not fix it, and this was measured rather than assumed: `--no-save`
/// rewrote that yarn.lock byte-for-byte identically to the control, and
/// `--no-package-lock` left it alone but failed the install outright
/// (`ERR_INVALID_ARG_TYPE`). npm has no read-but-do-not-write mode short of
/// `npm ci`, which deletes `node_modules` and hard-fails on a stale lockfile,
/// too destructive for a build the engineer did not ask for. Only yarn classic
/// has a clean flag (`--pure-lockfile`).
///
/// So capture and restore instead. The scope is deliberately narrow: only files
/// a package manager owns, only around the install spawn, and only in the two
/// directories an install can write one: the install cwd, and the repo root
/// above it, since a pnpm/yarn workspace keeps its lockfile at the root while
/// `install.installCwd` points at a package.
///
/// A file that was absent before and exists after is removed rather than kept.
/// An unexpected `package-lock.json` in a yarn repo is the same defect as a
/// rewritten one, and it is the form the daemon actually produced.
struct LockfileGuard {
    /// `None` means the file did not exist when we captured. The `SystemTime`
    /// is the file's mtime, restored alongside the bytes; see `restore`.
    entries: Vec<(PathBuf, Option<(Vec<u8>, Option<std::time::SystemTime>)>)>,
}

impl LockfileGuard {
    fn capture(install_cwd: &Path, repo_root: &Path) -> Self {
        let mut dirs: Vec<&Path> = vec![install_cwd];
        if repo_root != install_cwd {
            dirs.push(repo_root);
        }
        let mut entries = Vec::new();
        for dir in dirs {
            for name in LOCKFILE_NAMES {
                let path = dir.join(name);
                // `read` failing for any reason other than absence still
                // records `None`, and the restore below only acts when the
                // after-state differs, so an unreadable file is left alone.
                let before = fs::read(&path).ok().map(|bytes| {
                    let mtime = fs::metadata(&path).and_then(|m| m.modified()).ok();
                    (bytes, mtime)
                });
                entries.push((path.clone(), before));
            }
        }
        Self { entries }
    }

    /// Put back anything the install changed. Best-effort and silent on
    /// success. A failure to restore must not fail a build that otherwise
    /// worked, so it warns instead; a lockfile we could not put back is
    /// something the engineer needs to know about.
    fn restore(&self) {
        for (path, before) in &self.entries {
            let after = fs::read(path).ok();
            if after.as_ref() == before.as_ref().map(|(bytes, _)| bytes) {
                continue;
            }
            let outcome = match before {
                Some((bytes, mtime)) => fs::write(path, bytes).and_then(|()| {
                    // Put the timestamp back too. "We did not modify your repo"
                    // should be true of the mtime and not only of the bytes: a
                    // build tool that stats the lockfile sees a fresh write, and
                    // so does anyone reading `ls -l` after a build they did not
                    // run. Best-effort: a file we could rewrite but not
                    // re-stamp is still restored, so this must not turn into a
                    // failure.
                    if let Some(t) = mtime {
                        let _ = fs::File::options()
                            .write(true)
                            .open(path)
                            .and_then(|f| f.set_modified(*t));
                    }
                    Ok(())
                }),
                // Absent before, present now: the install created it.
                None => fs::remove_file(path),
            };
            match outcome {
                Ok(()) => tracing::info!(
                    "[bundler] restored {} — the install rewrote it, and we do not modify the repo",
                    path.display()
                ),
                Err(err) => tracing::warn!(
                    "[bundler] could not restore {} after the install: {err:#}",
                    path.display()
                ),
            }
        }
    }
}

/// Restore happens on `Drop` rather than at the end of the happy path. A failed
/// install is when a half-rewritten lockfile is most likely, and every `?` in
/// these two functions returns past any explicit call site we could write.
#[cfg(test)]
mod lockfile_guard_tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sc-lockguard-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_rewritten_lockfile_is_put_back() {
        // The baserow case: the install rewrites a lockfile it does not own.
        let dir = tmp("rewrite");
        let lock = dir.join("yarn.lock");
        fs::write(&lock, b"# original\n").unwrap();

        {
            let _guard = LockfileGuard::capture(&dir, &dir);
            fs::write(&lock, b"# rewritten by the package manager\n").unwrap();
        }

        assert_eq!(fs::read(&lock).unwrap(), b"# original\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lockfile_the_install_invented_is_removed() {
        // Also baserow: `npm install` in a yarn repo leaves a package-lock.json
        // that was never there. Same defect, different shape.
        let dir = tmp("invented");
        let lock = dir.join("package-lock.json");

        {
            let _guard = LockfileGuard::capture(&dir, &dir);
            fs::write(&lock, b"{}").unwrap();
        }

        assert!(!lock.exists(), "a lockfile the build created is not left behind");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_untouched_lockfile_is_not_rewritten() {
        // Restoring must be a no-op when nothing changed, otherwise the guard
        // itself becomes a source of mtime bumps, which is the other half of
        // the bug it exists to fix.
        let dir = tmp("untouched");
        let lock = dir.join("pnpm-lock.yaml");
        fs::write(&lock, b"lockfileVersion: 9\n").unwrap();
        let before = fs::metadata(&lock).unwrap().modified().unwrap();

        drop(LockfileGuard::capture(&dir, &dir));

        assert_eq!(fs::metadata(&lock).unwrap().modified().unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_restored_lockfile_keeps_its_original_mtime() {
        // "We did not modify your repo" has to be true of the timestamp as
        // well. Anything that stats the lockfile, a build tool's cache key, an
        // engineer reading `ls -l` after a build they never ran, sees a fresh
        // write otherwise, and the bytes being identical does not help it.
        let dir = tmp("mtime");
        let lock = dir.join("yarn.lock");
        fs::write(&lock, b"# original\n").unwrap();
        // Backdate it, so "restored" is distinguishable from "written now".
        let original = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        fs::File::options()
            .write(true)
            .open(&lock)
            .unwrap()
            .set_modified(original)
            .unwrap();
        let before = fs::metadata(&lock).unwrap().modified().unwrap();

        {
            let _guard = LockfileGuard::capture(&dir, &dir);
            fs::write(&lock, b"# rewritten by the package manager\n").unwrap();
        }

        assert_eq!(fs::read(&lock).unwrap(), b"# original\n");
        assert_eq!(fs::metadata(&lock).unwrap().modified().unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_workspace_root_lockfile_is_covered_too() {
        // pnpm and yarn workspaces keep one lockfile at the root while
        // `install.installCwd` points at a package below it, so capturing only
        // the install cwd would miss the common monorepo shape entirely.
        let root = tmp("workspace");
        let app = root.join("apps/web");
        fs::create_dir_all(&app).unwrap();
        let lock = root.join("pnpm-lock.yaml");
        fs::write(&lock, b"lockfileVersion: 9\n").unwrap();

        {
            let _guard = LockfileGuard::capture(&app, &root);
            fs::write(&lock, b"lockfileVersion: 9\nrewritten: true\n").unwrap();
        }

        assert_eq!(fs::read(&lock).unwrap(), b"lockfileVersion: 9\n");
        let _ = fs::remove_dir_all(&root);
    }
}

impl Drop for LockfileGuard {
    fn drop(&mut self) {
        self.restore();
    }
}

async fn install_deps(
    install_cwd: &Path,
    repo_root: &Path,
    scratch: &Path,
    toolchain: &ToolchainInfo,
    run_install_scripts: bool,
    // The manifest's `install.registry` map (issue #278), rendered to flags by
    // `registry_flags` on the arm for whichever package manager is chosen.
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    // See `LockfileGuard`: the install writes into the repo on every build.
    let _lockfiles = LockfileGuard::capture(install_cwd, repo_root);
    // Node-version pin handling happens in `preflight_node_pin`,
    // called once per build in `build_live_bundle` (so it also covers
    // the custom-install / skip-install / cached-node_modules branches
    // that never reach this function). By the time this runs, the Node
    // from `node:` (if one is needed) is installed and
    // `node_manager::build_command` wraps the spawns below with it.
    let bin = toolchain.package_manager.binary();
    // When the project pins a `packageManager` and Corepack is on PATH
    // we invoke `corepack <pm> install ...`. This bypasses the
    // `corepack enable`-installed shims (and the system pm fallback)
    // entirely: Corepack reads the version straight from the
    // package.json under `cwd` and downloads it on demand. The bin
    // string we surface to the classifier and install.log stays
    // `<pm>` (not `corepack <pm>`) since that's what the user thinks
    // of their package manager as.
    //
    // `node_manager::build_command` wraps the binary with the version
    // manager named in statecraft.yaml `node:` when the running Node is
    // not that version. No-op otherwise.
    // Record which build of `<pm>` is about to run before running it; see
    // `probe_toolchain_provenance`. Cheap, bounded, and the only thing that
    // names the cause when the package manager itself is the problem.
    let provenance = probe_toolchain_provenance(bin, install_cwd).await;
    tracing::info!(
        "[bundler] install toolchain in {}: {}",
        install_cwd.display(),
        provenance.trim().replace('\n', " | "),
    );

    let mut cmd = if toolchain.corepack {
        let mut c = crate::node_manager::build_command("corepack", install_cwd);
        // `corepack <pm>@<exact>` outranks both corepack's Last Known Good file
        // and an absent `packageManager` field — the two things that between
        // them ran Berry 3.8.3 against a v1 yarn.lock in issue #294. With no
        // pin this is the bare `corepack <pm>` it has always been.
        match &toolchain.pinned_version {
            Some(v) => c.arg(format!("{bin}@{v}")),
            None => c.arg(bin),
        };
        c
    } else {
        crate::node_manager::build_command(bin, install_cwd)
    };
    cmd.current_dir(install_cwd);
    // Corepack prompts on stdin when the pinned PM version isn't yet
    // downloaded ("? Do you want to continue? [Y/n]"). The daemon
    // never has a stdin to answer, so the install hangs / errors.
    // `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` short-circuits the prompt
    // and proceeds with the download. Set it unconditionally: if
    // we're not going through Corepack the env var is a no-op.
    cmd.env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
    // Statecraft owns the install, and the build needs dev dependencies.
    // `NODE_ENV=production`, from `env:` in statecraft.yaml or the daemon's
    // own environment, makes npm, pnpm and Yarn 1 leave them out.
    cmd.env_remove("NODE_ENV");
    match toolchain.package_manager {
        PackageManager::Npm => {
            for flag in registry_flags(npm_registries, PackageManager::Npm) {
                cmd.arg(flag);
            }
            cmd.args(["install", "--prefer-offline", "--no-audit", "--no-fund"]);
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
        PackageManager::Pnpm => {
            cmd.args(["install", "--prefer-offline"]);
            // pnpm ≥9.3 refuses to run when a `packageManager` field names a
            // different manager ("This project is configured to use npm…").
            // It walks up from cwd, so the offending field can live at a
            // workspace root above `install_cwd`, which we can't reliably read
            // ourselves. Whenever we're invoking the system pnpm directly
            // (`corepack == false`, i.e. the manifest's explicit
            // `install.packageManager: pnpm` override, our own documented
            // recovery for the npm-11 arborist crash), disable the strict
            // check: the override is intentional, and the flag is a no-op on
            // repos with no `packageManager` field. Going through Corepack
            // instead means the field said pnpm, so the check can't fire.
            if !toolchain.corepack {
                cmd.arg("--config.package-manager-strict=false");
            }
            // pnpm asks before purging a `node_modules` it doesn't recognise,
            // which it finds whenever the previous install used a different
            // pnpm version or store layout. The daemon has no terminal to
            // answer with, so pnpm aborts
            // (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`) and the build
            // fails for a reason unrelated to the repo. Answer it up front.
            // A machine hits this the first time its pnpm version changes,
            // so immediately after any pin lands.
            cmd.arg("--config.confirm-modules-purge=false");
            // pnpm 11 turned "a dependency wanted to run a build script and I
            // skipped it" from a warning into a hard error
            // (`ERR_PNPM_IGNORED_BUILDS`). For Statecraft that is pure noise:
            // the install above already passes `--ignore-scripts` by default,
            // so we are being failed for doing exactly what we asked for. It is
            // also not rare: 5 of the 22 demo repos hit it on esbuild alone,
            // and an arbitrary brownfield repo has no reason to carry the
            // `onlyBuiltDependencies` allow-list that would satisfy it.
            // Restores pnpm 10's behaviour: still warns, doesn't fail.
            cmd.arg("--config.strict-dep-builds=false");
            // A repo's `packageManager` field re-triggers pnpm's own
            // self-switcher, which fetches that exact version and runs it. We
            // have already chosen the version by this point — that is the whole
            // of "the package-manager version is chosen, never inherited" — so
            // the switcher can only disagree with us. When it disagrees badly
            // the failure is opaque: `element-hq/compound-web` pins
            // `pnpm@12.3.4`, the fetch lands a shim with no shebang, and every
            // install dies `ENOEXEC` naming the shim rather than the pin
            // (issue #287). The documented escape hatch was an explicit
            // `installCommand`, which is a bad trade: it suppresses
            // `install.packageManager` entirely, so the author loses the
            // version selection they were reaching for.
            cmd.arg("--config.manage-package-manager-versions=false");
            // Issue #278. A private scope routed by a committed `.npmrc` is
            // ordinary for a company design system, and the packages are just
            // as ordinarily mirrored on public npm at matching versions, so a
            // scope redirect is all an import needs. The `--config.` form is
            // the one measured to beat a project `.npmrc`; the env-var form
            // does not.
            for flag in registry_flags(npm_registries, PackageManager::Pnpm) {
                cmd.arg(flag);
            }
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
        PackageManager::Yarn => {
            // Issue #278. Yarn takes neither of `registry_flags`' forms; see
            // `registry_env` for the measurements. Berry reads
            // `YARN_NPM_REGISTRY_SERVER`, Classic reads `npm_config_registry`,
            // and a scoped entry reaches neither — `registry_support_warnings`
            // reports that rather than letting the key look applied.
            for (k, v) in registry_env(npm_registries, PackageManager::Yarn) {
                cmd.env(k, v);
            }
            cmd.args(["install", "--silent"]);
            // Ask the actual binary its version rather than guessing from the
            // lockfile header or repo config (#179 A2: neo-brutalism ships a
            // v1-format lockfile but the installed yarn is Berry, so every
            // file/marker heuristic misfires; only the binary knows).
            let yarn_major = yarn_major_version(
                install_cwd,
                toolchain.corepack,
                toolchain.pinned_version.as_deref(),
            )
            .await;
            if !run_install_scripts {
                // `npm_config_ignore_scripts` is a Yarn 1 mechanism; Berry
                // does not read it. On a Berry monorepo every package's build
                // script still ran, so a design-system import sat through
                // node-gyp compiles (`ttf2woff2`) and React Native
                // postinstalls it believed it had disabled, and blew the
                // 20-minute build cap on install alone.
                //
                // Berry's equivalent is `--mode=skip-build`, not
                // `enableScripts: false`: yarn's docs note that setting
                // changes the content of the generated artifacts, while
                // skip-build only skips running the scripts, which is what a
                // throwaway CI install wants.
                //
                // On an unknown version, add nothing, as with
                // `--ignore-optional` below: `--mode=skip-build` breaks a
                // Yarn 1 install, while a missing flag only means a slow one.
                cmd.env("npm_config_ignore_scripts", "true");
                if matches!(yarn_major, Some(major) if major >= 2) {
                    cmd.arg("--mode=skip-build");
                }
            }
            // Yarn 1 (Classic) has a cache-lookup bug where platform-specific
            // optional deps (e.g. `@rollup/rollup-openbsd-x64` on macOS) hit
            // ENOENT in the local `.yarn-tarball.tgz` cache and abort the whole
            // install; `--ignore-optional` works around it. Yarn 2+ (Berry)
            // skips mismatched optional deps cleanly and rejects the flag
            // outright. Unknown version → don't add it: a missing flag is the
            // pre-existing optional-dep friction (clear workaround), a wrong
            // flag hard-breaks the Berry install.
            if yarn_major == Some(1) {
                cmd.arg("--ignore-optional");
                // Yarn classic is the only manager with a clean
                // read-but-don't-write flag. `LockfileGuard` restores the file
                // either way, but not writing it in the first place is better:
                // the restore still bumps an mtime, and a guard that never has
                // to fire cannot fire late. Berry rejects this flag outright,
                // which is why it is inside the `Some(1)` arm.
                cmd.arg("--pure-lockfile");
            }
        }
        PackageManager::Bun => {
            for flag in registry_flags(npm_registries, PackageManager::Bun) {
                cmd.arg(flag);
            }
            cmd.arg("install");
            if !run_install_scripts {
                cmd.arg("--ignore-scripts");
            }
        }
    }
    let output = output_grouped_with_timeout(cmd, registry, Some(INSTALL_TIMEOUT))
        .await
        .map_err(|e| {
            let stderr = format!("{e}");
            let log_path = write_install_log(scratch, install_cwd, bin, "", &stderr, &provenance);
            // Two different failures arrive here. A timeout is not a spawn
            // failure and must not be classified as one: the classifier's
            // advice ("is the package manager installed?") would send the
            // agent chasing the wrong thing entirely.
            if e.kind() == std::io::ErrorKind::TimedOut {
                return ImportError {
                    command: None,
                    title: "Dependency install timed out".to_string(),
                    detail: format!(
                        "`{bin} install` in `{}` did not finish within {} minutes and was terminated.",
                        install_cwd.display(),
                        INSTALL_TIMEOUT.as_secs() / 60,
                    ),
                    suggestion: Some(
                        "This is a scope problem, not a config-guess problem — re-running the same \
                         install will hang the same way. Scope the install to the package that \
                         holds your entry (`pnpm install --filter <pkg>...`, \
                         `yarn workspaces focus <pkg>`) so the rest of the monorepo isn't \
                         installed. If the repo genuinely cannot be installed in parts, stop and \
                         report that rather than retrying."
                            .to_string(),
                    ),
                    log_path,
                };
            }
            // ENOENT here = `<pm>` binary not on PATH. The classifier picks
            // this up from stderr too (we synthesise a stderr line so it lands
            // in the same code path).
            let mut err = classify_install_error(
                bin,
                None,
                &stderr,
                "Dependency install failed to spawn",
            );
            err.log_path = log_path;
            err
        })?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        let log_path = write_install_log(scratch, install_cwd, bin, &stdout, &stderr, &provenance);
        // Some package managers (notably pnpm) report fatal errors on
        // stdout: `ERR_PNPM_NO_PKG_MANIFEST`, `ERR_PNPM_OUTDATED_LOCKFILE`,
        // etc. Combine both streams so the classifier sees the failure
        // text whichever way it landed.
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        // Auto-recover from npm 11's `ruleset`-undefined arborist crash by
        // retrying the repo install with pnpm (which doesn't share npm's
        // arborist resolver). Fires only when the install we just ran was
        // npm; if the user already forced pnpm/yarn this signature can't
        // apply. Mirrors the scratch-toolchain pnpm retry
        // (`ensure_scratch_toolchain` → `is_npm_arborist_invalid_version`),
        // applied to the user's repo. The fallback install ignores the
        // repo's `packageManager` field and disables pnpm's strict check
        // so it can run against an npm-pinned, lockfile-less repo, see
        // `run_repo_pnpm_fallback_install`. Keep this signature in sync
        // with the classifier arm in `classify_install_error`.
        if toolchain.package_manager == PackageManager::Npm && is_npm11_ruleset_bug(&combined) {
            tracing::info!(
                "[bundler] npm install hit the npm 11 `ruleset` resolver bug at {}; \
                 wiping node_modules + package-lock.json and retrying once with pnpm",
                install_cwd.display(),
            );
            // The repo is lockfile-less (that's the bug's precondition), so
            // there's no committed lockfile to clobber, only npm's partial
            // output from the crashed run.
            let _ = fs::remove_dir_all(install_cwd.join("node_modules"));
            let _ = fs::remove_file(install_cwd.join("package-lock.json"));
            let retry =
                run_repo_pnpm_fallback_install(install_cwd, run_install_scripts, registry).await?;
            if retry.status.success() {
                return Ok(());
            }
            // pnpm also failed. Surface the pnpm failure classified as pnpm
            // (so pnpm-specific patterns fire), but with a title that records
            // the auto-retry already happened: neither a human nor the
            // DS-import agent should be told to "switch to pnpm" when we just
            // did exactly that.
            let r_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let r_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            let r_log_path = append_install_log(
                scratch,
                install_cwd,
                "pnpm install (npm 11 ruleset auto-retry)",
                &r_stdout,
                &r_stderr,
                "",
            );
            let r_combined = if r_stderr.trim().is_empty() {
                r_stdout.clone()
            } else if r_stdout.trim().is_empty() {
                r_stderr.clone()
            } else {
                format!("{r_stdout}\n{r_stderr}")
            };
            let mut err = classify_install_error(
                "pnpm",
                retry.status.code(),
                &r_combined,
                "Dependency install failed (npm 11 ruleset bug; pnpm auto-retry also failed)",
            );
            err.log_path = r_log_path;
            return Err(err);
        }
        // Auto-recover from a package manager that crashed inside its own code
        // rather than reporting a problem with the repo. Nothing about the
        // config can fix that: the version is chosen by the environment, so
        // re-running the identical command resolves the identical broken build.
        // The only escape is to name a version explicitly. Keep this
        // signature in sync with the classifier arm in `classify_install_error`.
        if let Some(pinned) = known_good_version(toolchain.package_manager)
            // A corrupt store crashes identically on every version, so the
            // pinned retry is minutes of wall clock that cannot succeed, and
            // its failure previously read as confirming the generic "broken
            // build" message.
            .filter(|_| is_package_manager_internal_crash(&combined))
            .filter(|_| !is_package_manager_store_corruption(&combined))
        {
            tracing::warn!(
                "[bundler] `{bin}` crashed inside its own code at {}; retrying once with \
                 corepack {bin}@{pinned}. Toolchain was: {}",
                install_cwd.display(),
                provenance.trim().replace('\n', " | "),
            );
            let retry = run_pinned_pm_install(
                install_cwd,
                toolchain.package_manager,
                pinned,
                run_install_scripts,
                npm_registries,
                registry,
            )
            .await?;
            let r_label = format!("{bin}@{pinned} install (broken-package-manager auto-retry)");
            if retry.status.success() {
                // Record the recovery even on success: the build worked, but
                // the machine is still resolving a broken package manager for
                // every other project on it, and that only ever gets fixed if
                // somebody is told.
                let _ = append_install_log(
                    scratch,
                    install_cwd,
                    &r_label,
                    "",
                    "(succeeded after the environment's package manager crashed)",
                    "",
                );
                return Ok(());
            }
            let r_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
            let r_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
            let r_log_path =
                append_install_log(scratch, install_cwd, &r_label, &r_stdout, &r_stderr, "");
            let r_combined = if r_stderr.trim().is_empty() {
                r_stdout.clone()
            } else if r_stdout.trim().is_empty() {
                r_stderr.clone()
            } else {
                format!("{r_stdout}\n{r_stderr}")
            };
            let mut err = classify_install_error(
                bin,
                retry.status.code(),
                &r_combined,
                "Dependency install failed (package manager crashed; pinned-version retry also failed)",
            );
            err.log_path = r_log_path;
            return Err(err);
        }
        let mut err = classify_install_error(
            bin,
            output.status.code(),
            &combined,
            "Dependency install failed",
        );
        err.log_path = log_path;
        return Err(err);
    }
    Ok(())
}

/// Run an arbitrary user-supplied install command via `sh -c` from the
/// given `install_cwd`. The command string is treated as opaque shell
/// input: no parsing, no flag injection. Used when the sidecar carries
/// `installCommand` (advanced override). Surfaces failures through the
/// same classifier as the built-in install path so a `pnpm: command not
/// found` from a custom command still produces the actionable message.
async fn run_install_command(
    install_cwd: &Path,
    repo_root: &Path,
    scratch: &Path,
    command: &str,
    // The manifest's `install.registry` (issue #278). Only the default entry
    // is deliverable here: `npm_config_registry` is read from the environment
    // by every manager, but the per-scope form is not (verified against pnpm
    // with a project `.npmrc` in play), and a flag cannot be added to an
    // opaque shell string. A repo that needs a SCOPE override and a custom
    // install command therefore has to put the flag in the command itself —
    // which is what this key exists to avoid, so the manifest docs say to
    // prefer dropping the custom command.
    npm_registries: &std::collections::BTreeMap<String, String>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    // The author's own command string, so there is no flag to add. This is
    // the case that produced the measurement in `LockfileGuard`'s docs.
    let _lockfiles = LockfileGuard::capture(install_cwd, repo_root);
    // Which package manager this command names, if it names one we recognise.
    // Only ever compared against the fixed set: the command itself is a user
    // string and never reaches a shell through this value.
    let named_pm = command
        .split_whitespace()
        .next()
        .and_then(PackageManager::from_str_opt);
    let provenance = match named_pm {
        Some(pm) => probe_toolchain_provenance(pm.binary(), install_cwd).await,
        None => String::new(),
    };
    if !provenance.is_empty() {
        tracing::info!(
            "[bundler] custom install toolchain in {}: {}",
            install_cwd.display(),
            provenance.trim().replace('\n', " | "),
        );
    }

    // `build_sh_command` wraps `sh -c "<command>"` with the user's
    // version manager when the repo's Node pin doesn't match the
    // daemon's. The wrap covers every binary the user's command
    // pipeline names (`pnpm install`, `npm install --filter ...`,
    // etc.), since the wrapped subprocess gets the right Node on
    // PATH ahead of inheritance.
    let mut cmd = crate::node_manager::build_sh_command(command, install_cwd);
    cmd.current_dir(install_cwd)
        // See `install_deps` for the rationale: Corepack will prompt
        // for download permission without this when the pinned PM
        // version isn't local yet.
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        // See `install_deps`: the build needs dev dependencies.
        .env_remove("NODE_ENV");
    if let Some(url) = npm_registries
        .get("default")
        .or_else(|| npm_registries.get("*"))
    {
        cmd.env("npm_config_registry", url);
        // Yarn Berry does not read `npm_config_registry`; its lever is this.
        // Set unconditionally — every other manager ignores it, and the
        // command is an opaque string, so we cannot tell which one it names
        // any more precisely than `named_pm` already does.
        cmd.env("YARN_NPM_REGISTRY_SERVER", url);
    }
    // The same node_modules-purge prompt `install_deps` answers with a flag.
    // We can't add a flag to an opaque shell string, and pnpm ignores
    // `npm_config_confirm_modules_purge` (verified), so `CI` is the only lever.
    // Set it for pnpm only: Yarn Berry also reads `CI`, and there it silently
    // turns `yarn install` into an immutable install that fails whenever the
    // lockfile would change.
    if named_pm == Some(PackageManager::Pnpm) {
        cmd.env("CI", "true");
        // NOTE: `install_deps`' other pnpm guard (`--config.strict-dep-builds=false`,
        // which stops pnpm 11 hard-failing on build scripts it was told to skip)
        // has no working equivalent here. `npm_config_strict_dep_builds` is not
        // read from the environment (verified against pnpm 11.23.0; an early
        // test appeared to pass only because the install was already
        // up-to-date and never re-evaluated build scripts), and a flag cannot
        // be added to an opaque shell string. A repo that supplies its own
        // `installCommand` therefore owns this: it needs `allowBuilds:` in its
        // `pnpm-workspace.yaml` (pnpm 11's replacement for
        // `onlyBuiltDependencies`, and for the `pnpm` block in package.json,
        // which pnpm 11 ignores entirely).
    }
    let output = output_grouped(cmd, registry).await.map_err(|e| {
        let stderr = format!("`sh -c {command:?}`: {e}");
        let log_path = write_install_log(scratch, install_cwd, command, "", &stderr, &provenance);
        ImportError {
            command: None,
            title: "Custom install command failed to spawn".to_string(),
            detail: stderr,
            suggestion: None,
            log_path,
        }
    })?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        let log_path = write_install_log(scratch, install_cwd, command, &stdout, &stderr, &provenance);
        // Best-guess PM label from the first whitespace-delimited token:
        // makes the classified hints (catalog:, workspace:*, etc.) still
        // fire even though the user typed the command verbatim.
        let pm_label = command.split_whitespace().next().unwrap_or("install");
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        // Same auto-recovery as `install_deps`, reached differently. A custom
        // command can't have its binary swapped: it's an opaque shell string
        // that may name its package manager repeatedly, with flags we must not
        // disturb. So pin what the name resolves to instead, by putting a shim
        // directory in front of PATH. The prepend has to happen inside the
        // script rather than via `.env("PATH", …)`: `build_sh_command` wraps
        // with `fnm exec` / `nvm use`, and both prepend their own Node bin
        // directory to whatever PATH the parent handed them.
        if let Some((pm, pinned)) = named_pm
            .and_then(|pm| known_good_version(pm).map(|v| (pm, v)))
            // A corrupt store crashes identically on every version, so the
            // pinned retry is minutes of wall clock that cannot succeed, and
            // its failure previously read as confirming the generic "broken
            // build" message.
            .filter(|_| is_package_manager_internal_crash(&combined))
            .filter(|_| !is_package_manager_store_corruption(&combined))
        {
            if let Some(shim_dir) = write_pm_pin_shim(scratch, pm.binary(), pinned) {
                tracing::warn!(
                    "[bundler] `{}` crashed inside its own code running the custom install \
                     command at {}; retrying once with {}@{pinned} pinned on PATH. \
                     Toolchain was: {}",
                    pm.binary(),
                    install_cwd.display(),
                    pm.binary(),
                    provenance.trim().replace('\n', " | "),
                );
                let script = format!("PATH=\"{}:$PATH\"; {command}", shim_dir.display());
                let mut retry_cmd = crate::node_manager::build_sh_command(&script, install_cwd);
                retry_cmd
                    .current_dir(install_cwd)
                    .env_remove("NODE_ENV")
                    .env("COREPACK_ENABLE_STRICT", "0")
                    .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
                    .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
                if pm == PackageManager::Pnpm {
                    // The retry runs a different pnpm version than the attempt
                    // that just failed, so the node_modules-purge prompt is
                    // likelier here than anywhere. Same pnpm-only narrowing as
                    // the first attempt above.
                    retry_cmd.env("CI", "true");
                }
                let spawned = output_grouped(retry_cmd, registry).await;
                if let Err(e) = &spawned {
                    // Never silent. A retry that can't even start used to fall
                    // through to the generic classification, which would then
                    // describe the original failure as if nothing had been
                    // tried, the same shape of missing signal that made this
                    // whole class of bug take an hour to find.
                    tracing::warn!(
                        "[bundler] pinned-version retry could not be spawned at {}: {e}",
                        install_cwd.display(),
                    );
                }
                if let Ok(retry) = spawned {
                    let r_label =
                        format!("{command}  (with {}@{pinned} pinned)", pm.binary());
                    if retry.status.success() {
                        let _ = append_install_log(
                            scratch,
                            install_cwd,
                            &r_label,
                            "",
                            "(succeeded after the environment's package manager crashed)",
                            "",
                        );
                        return Ok(());
                    }
                    let r_stdout = String::from_utf8_lossy(&retry.stdout).into_owned();
                    let r_stderr = String::from_utf8_lossy(&retry.stderr).into_owned();
                    let r_log_path = append_install_log(
                        scratch,
                        install_cwd,
                        &r_label,
                        &r_stdout,
                        &r_stderr,
                        "",
                    );
                    let r_combined = if r_stderr.trim().is_empty() {
                        r_stdout.clone()
                    } else if r_stdout.trim().is_empty() {
                        r_stderr.clone()
                    } else {
                        format!("{r_stdout}\n{r_stderr}")
                    };
                    let mut err = classify_install_error(
                        pm_label,
                        retry.status.code(),
                        &r_combined,
                        "Custom install command failed (package manager crashed; pinned-version retry also failed)",
                    );
                    err.log_path = r_log_path;
                    return Err(err);
                }
            }
        }
        let mut err = classify_install_error(
            pm_label,
            output.status.code(),
            &combined,
            "Custom install command failed",
        );
        err.log_path = log_path;
        return Err(err);
    }
    Ok(())
}

/// Build a PATH value with `<install_cwd>/node_modules/.bin` prepended
/// to the daemon's inherited PATH. Lets `--workspace-build-cmd` invoke
/// workspace-local CLIs (`turbo`, `nx`, `lerna`, `tsc`, ...) without a
/// `pnpm exec` / `npx` wrapper, mirroring what `npm run` / `pnpm exec`
/// do under the hood. The install step that ran before us populates
/// `node_modules/.bin/`; if install was skipped or `install_cwd` has no
/// `node_modules`, the prepended path simply doesn't exist and
/// resolution falls through to the inherited PATH.
fn workspace_build_path_with_node_modules_bin(install_cwd: &Path) -> std::ffi::OsString {
    use std::env;
    let bin_dir = install_cwd.join("node_modules").join(".bin");
    let mut parts = vec![bin_dir];
    if let Some(current) = env::var_os("PATH") {
        parts.extend(env::split_paths(&current));
    }
    env::join_paths(parts).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// Run the engineer's `--workspace-build-cmd` shell command from
/// `install_cwd`. Sits between dependency install and `vite build`: the
/// engineer names a command (`pnpm -r build`, `turbo run build`, etc.)
/// the daemon shells verbatim so workspace-internal packages whose
/// `main`/`exports` point at `dist/` are populated before the bundler
/// tries to resolve them. Failures land in
/// `<scratch>/workspace-build.log` so they don't get confused with
/// install-phase or vite-phase failures.
/// The package manager and exact version `install.packageManager` names, such
/// as `pnpm@10.33.0`. Bun has no Corepack route, and its version is checked
/// before install instead.
fn manifest_pm_pin(install: &InstallOverrides) -> Option<(&'static str, &str)> {
    let pm = install.package_manager?;
    let version = install.package_manager_version.as_deref()?;
    (pm != PackageManager::Bun).then(|| (pm.binary(), version))
}

async fn run_workspace_build_command(
    install_cwd: &Path,
    scratch: &Path,
    command: &str,
    pin: Option<(&str, &str)>,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    // With a pinned package manager, a bare `pnpm` in the command runs the
    // pinned version too, as the install did. The prepend is inside the
    // script, for the reason given in `run_install_command`.
    let pinned_script;
    let script = match pin.and_then(|(pm, version)| write_pm_pin_shim(scratch, pm, version)) {
        Some(dir) => {
            pinned_script = format!("PATH=\"{}:$PATH\"; {command}", dir.display());
            pinned_script.as_str()
        }
        None => command,
    };
    // Same wrap as `run_install_command`: version-manager-routed when
    // the repo pins a Node version that doesn't match the daemon's.
    // The `PATH` env we set below is preserved through fnm/volta's
    // exec (they prepend the version's bin dir to whatever PATH the
    // parent passed) and through nvm's `nvm use` (which prepends
    // similarly inside its bash wrapper).
    let mut cmd = crate::node_manager::build_sh_command(script, install_cwd);
    cmd.current_dir(install_cwd)
        // See `install_deps` for the rationale: Corepack will prompt
        // for download permission without this when the pinned PM
        // version isn't local yet.
        .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
        // Prepend `<install_cwd>/node_modules/.bin` to PATH so bare
        // workspace-local CLIs (`turbo`, `nx`, ...) resolve without
        // needing a `pnpm exec` / `npx` wrapper.
        .env("PATH", workspace_build_path_with_node_modules_bin(install_cwd));
    let output = output_grouped(cmd, registry).await.map_err(|e| {
        let stderr = format!("`sh -c {command:?}`: {e}");
        let log_path = write_workspace_build_log(scratch, install_cwd, command, "", &stderr);
        ImportError {
            command: None,
            title: "Workspace build command failed to spawn".to_string(),
            detail: stderr,
            suggestion: None,
            log_path,
        }
    })?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        let log_path = write_workspace_build_log(scratch, install_cwd, command, &stdout, &stderr);
        // Workspace builds use whichever runner the user picked (pnpm /
        // turbo / nx / make / a custom script), so there's no single
        // error vocabulary. We classify the most common monorepo
        // failure mode (subpackage `node_modules` missing → `tsc /
        // next / etc command not found`); everything else falls back
        // to the head-of-stderr surface.
        let combined = if stderr.trim().is_empty() {
            stdout.clone()
        } else if stdout.trim().is_empty() {
            stderr.clone()
        } else {
            format!("{stdout}\n{stderr}")
        };
        if let Some(mut classified) =
            classify_workspace_build_error(command, install_cwd, output.status.code(), &combined)
        {
            classified.log_path = log_path;
            return Err(classified);
        }
        // Monorepo tools print each package's output to stdout, so the
        // error is read from both streams.
        let excerpt = error_lines_excerpt(&combined);
        return Err(ImportError {
            command: None,
            title: "Workspace build command failed".to_string(),
            detail: format!(
                "`{command}` exited {:?} from `{}`\n\n{}",
                output.status.code(),
                install_cwd.display(),
                excerpt.trim_end(),
            ),
            suggestion: Some(
                "`install.workspaceBuildCommand` failed in one of the repo's own packages. \
                 Run the same command from the install folder to see the whole output, which is also in the log below. \
                 If a package needs an environment variable to build, set it in `env:` in statecraft.yaml."
                    .to_string(),
            ),
            log_path,
        });
    }
    Ok(())
}

/// Recognise the `pnpm -r build` (or equivalent) failure pattern where
/// workspace subpackages don't have their own `node_modules` populated,
/// so subpackage build scripts can't find their devDependency binaries
/// (`tsc`, `next`, `react-router`, etc.). Round-3 onboarding hit this on
/// supabase, langfuse, plane, and dify: the daemon ran `pnpm install`
/// at the workspace root but the user's prior install state had stripped
/// per-package `node_modules`. The fix this points the user at is
/// removing `<repo>/node_modules` and re-importing so install runs
/// cleanly across all subpackages, or passing `--run-install-scripts`
/// so postinstall hooks (which often own per-package linking) run.
fn classify_workspace_build_error(
    command: &str,
    install_cwd: &Path,
    exit_code: Option<i32>,
    combined: &str,
) -> Option<ImportError> {
    let lower = combined.to_ascii_lowercase();
    // Both signals must fire: a subpackage warning that its
    // node_modules is missing, and a "command not found" for one of the
    // common build-script bins. (Either signal alone is too noisy:
    // pnpm prints the warning sometimes for harmless reasons, and
    // "command not found" can come from a typoed user script.)
    let node_modules_missing = lower.contains("local package.json exists, but node_modules missing");
    let bin_not_found = ["tsc:", "next:", "react-router:", "vite:", "rollup:", "webpack:"]
        .iter()
        .any(|bin| lower.contains(&format!("command not found: {bin}")));
    if !(node_modules_missing && bin_not_found) {
        return None;
    }
    let head: String = combined
        .lines()
        .take(10)
        .collect::<Vec<_>>()
        .join("\n");
    Some(ImportError {
        command: None,
        title: "Workspace subpackages aren't fully installed".to_string(),
        detail: format!(
            "`{command}` exited {:?} from `{}`. pnpm reports `Local package.json exists, \
             but node_modules missing` for one or more subpackages, and the build script \
             then failed because a tool from those subpackages' devDependencies isn't on \
             PATH. The daemon's install ran at the workspace root, but per-subpackage \
             `node_modules` are stale or never populated.\n\n{}",
            exit_code,
            install_cwd.display(),
            head.trim_end(),
        ),
        suggestion: Some(
            "Two ways to fix:\n\
             1. Remove `<repo>/node_modules` (and any subpackage `node_modules`) and re-touch \
                the entry — the daemon will reinstall cleanly.\n\
             2. Set `install.runInstallScripts: true` in `statecraft.yaml` and run \
                `statecraft design-system rebuild <workspace>/<slug>`, so postinstall hooks run; many monorepos rely on a postinstall to link subpackage \
                bins.\n\
             If neither helps, the workspace-build command itself probably needs a tighter \
             filter (e.g. `pnpm --filter '...^@<your-pkg>' build` instead of `pnpm -r build`) \
             so it doesn't try to build app packages whose deps aren't installed."
                .to_string(),
        ),
        log_path: None,
    })
}

/// Persist `--workspace-build-cmd` stdout/stderr to
/// `<scratch>/workspace-build.log`. Same shape as `write_install_log`
/// but a separate file so install-phase, workspace-build-phase, and
/// vite-phase failures are clearly distinguishable on disk.
fn write_workspace_build_log(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
) -> Option<PathBuf> {
    if create_build_folder(scratch).is_err() {
        return None;
    }
    let log_path = scratch.join("workspace-build.log");
    let mut log = String::new();
    log.push_str(&format!("=== workspace build command ===\n{command_label}\n"));
    log.push_str(&format!("=== cwd ===\n{}\n", install_cwd.display()));
    log.push_str("\n=== stdout ===\n");
    log.push_str(stdout);
    log.push_str("\n=== stderr ===\n");
    log.push_str(stderr);
    fs::write(&log_path, &log).ok().map(|_| log_path)
}

/// Persist install stdout/stderr to `<scratch>/install.log` so a failure
/// surfaced in `_status.md` carries a `log_path` an agent can open. Best-
/// effort: I/O errors here are swallowed (returning `None`), since a
/// log-write failure should not also fail the install it was meant to
/// document.
fn write_install_log(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
    provenance: &str,
) -> Option<PathBuf> {
    write_install_log_inner(
        scratch,
        install_cwd,
        command_label,
        stdout,
        stderr,
        provenance,
        false,
    )
}

/// Same, but adds to the existing log rather than replacing it. Used by the
/// auto-recovery retries: a retry that clobbered the log would delete the
/// evidence of the failure that triggered it, and that evidence is what a
/// human needs to see. It appends rather than writing a second file because
/// the worker ships a fixed whitelist of log filenames to the import agent
/// (`SCRATCH_LOGS` in `dsImport/bundlerRunner.ts`), so a new filename would
/// not be picked up.
fn append_install_log(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
    provenance: &str,
) -> Option<PathBuf> {
    write_install_log_inner(
        scratch,
        install_cwd,
        command_label,
        stdout,
        stderr,
        provenance,
        true,
    )
}

fn write_install_log_inner(
    scratch: &Path,
    install_cwd: &Path,
    command_label: &str,
    stdout: &str,
    stderr: &str,
    provenance: &str,
    append: bool,
) -> Option<PathBuf> {
    if create_build_folder(scratch).is_err() {
        return None;
    }
    let log_path = scratch.join("install.log");
    let mut log = String::new();
    // Which package-manager build ran, and who chose it. First, because when
    // an install fails inside the package manager itself this is the only
    // section that names the cause rather than the symptom.
    if !provenance.is_empty() {
        log.push_str("=== toolchain ===\n");
        log.push_str(provenance);
    }
    log.push_str(&format!("=== install command ===\n{command_label}\n"));
    log.push_str(&format!("=== install cwd ===\n{}\n", install_cwd.display()));
    log.push_str("\n=== stdout ===\n");
    log.push_str(stdout);
    log.push_str("\n=== stderr ===\n");
    log.push_str(stderr);
    if append {
        use std::io::Write;
        let appended = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .and_then(|mut f| write!(f, "\n\n{log}"));
        return appended.ok().map(|_| log_path);
    }
    fs::write(&log_path, &log).ok().map(|_| log_path)
}

/// Extract the most informative excerpt from install stderr for the
/// `_status.md` block. Many install failures (npm git-dep preparation,
/// pnpm engine checks, yarn registry errors) print 5–10 lines of
/// warnings before the actionable error line — naively taking the
/// first N lines truncates the real cause off the bottom. Scan the
/// full stderr for known error-code markers and, if found, return the
/// marker line plus the next few lines (which usually carry the detail
/// message — `No matching version found for foo@1.2.3`, `Cannot find
/// module ...`, etc.). Falls back to [`error_lines_excerpt`] when no
/// marker is present.
fn install_failure_excerpt(stderr: &str) -> String {
    const CONTEXT_LINES: usize = 4;
    let lines: Vec<&str> = stderr.lines().collect();
    if let Some(idx) = lines.iter().position(|line| is_priority_install_error_line(line)) {
        let end = (idx + 1 + CONTEXT_LINES).min(lines.len());
        return lines[idx..end].join("\n");
    }
    error_lines_excerpt(stderr)
}

/// The `wanted` engines in a pnpm ERR_PNPM_UNSUPPORTED_ENGINE message, such
/// as `{"pnpm":"12.3.4"}`. `text` is lowercased.
fn pnpm_wanted_engines(text: &str) -> Option<std::collections::BTreeMap<String, String>> {
    let start = text.find("wanted: {")? + "wanted: ".len();
    let end = start + text[start..].find('}')? + 1;
    serde_json::from_str(&text[start..end]).ok()
}

/// The lines of a command's output that report an error, from the end, where
/// the cause usually is. Tools print progress and warnings first, so the
/// first lines are rarely the error. Falls back to the last 8 lines.
pub(crate) fn error_lines_excerpt(output: &str) -> String {
    const MAX_LINES: usize = 10;
    let is_error = |line: &str| {
        let l = line.to_ascii_lowercase();
        // Size reports such as `dist/loggable-error.js  0.70 kB` are not errors.
        if l.contains(" kb") || l.contains(" mb") {
            return false;
        }
        l.contains("error")
            || l.contains("err_")
            || l.contains("err!")
            || l.contains("failed")
            || l.contains("elifecycle")
            || l.contains("cannot find")
            || l.contains("not found")
    };
    let lines: Vec<&str> = output.lines().filter(|l| !l.trim().is_empty()).collect();
    let mut picked: Vec<&str> = Vec::new();
    for line in lines.iter().rev() {
        if is_error(line) && !picked.contains(line) {
            picked.push(line);
            if picked.len() == MAX_LINES {
                break;
            }
        }
    }
    if picked.is_empty() {
        let start = lines.len().saturating_sub(8);
        return lines[start..].join("\n");
    }
    picked.reverse();
    picked.join("\n")
}

#[cfg(test)]
mod manifest_pm_pin_tests {
    use super::*;

    #[test]
    fn the_pinned_version_applies_to_pnpm_and_yarn_but_not_bun() {
        let mut install = InstallOverrides {
            package_manager: Some(PackageManager::Pnpm),
            package_manager_version: Some("10.33.0".into()),
            ..Default::default()
        };
        assert_eq!(manifest_pm_pin(&install), Some(("pnpm", "10.33.0")));
        install.package_manager = Some(PackageManager::Bun);
        assert_eq!(manifest_pm_pin(&install), None);
        install.package_manager = Some(PackageManager::Yarn);
        install.package_manager_version = None;
        assert_eq!(manifest_pm_pin(&install), None);
    }

    #[test]
    fn the_pin_script_runs_the_named_version_through_corepack() {
        let scratch = tempfile::tempdir().unwrap();
        let dir = write_pm_pin_shim(scratch.path(), "pnpm", "10.33.0").unwrap();
        let script = std::fs::read_to_string(dir.join("pnpm")).unwrap();
        assert_eq!(script, "#!/bin/sh\nexec corepack pnpm@10.33.0 \"$@\"\n");
    }
}

#[cfg(test)]
mod error_lines_excerpt_tests {
    use super::error_lines_excerpt;

    #[test]
    fn takes_error_lines_from_the_end_and_skips_size_reports() {
        let out = "packages/logger build: vite v7.3.7 building\n\
packages/logger build: dist/loggable-error.js  0.70 kB\n\
packages/logger build: transforming...\n\
packages/database build: Error: PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL.\n\
packages/database build: [ELIFECYCLE] Command failed with exit code 1.\n";
        let excerpt = error_lines_excerpt(out);
        assert!(excerpt.contains("DATABASE_URL"));
        assert!(excerpt.contains("ELIFECYCLE"));
        assert!(!excerpt.contains("loggable-error"));
        assert!(!excerpt.contains("transforming"));
    }

    #[test]
    fn reads_pnpm_wanted_engines() {
        let msg = "error: err_pnpm_unsupported_engine\n  unsupported engine for /repo: wanted: {\"pnpm\":\"12.3.4\"} (current: {\"node\":\"\",\"pnpm\":\"12.28.0\"})";
        let wanted = super::pnpm_wanted_engines(msg).unwrap();
        assert_eq!(wanted.get("pnpm").map(String::as_str), Some("12.3.4"));
        assert!(!wanted.contains_key("node"));
    }

    #[test]
    fn falls_back_to_the_last_lines() {
        let out = (1..=20).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let excerpt = error_lines_excerpt(&out);
        assert!(excerpt.starts_with("line 13"));
        assert!(excerpt.ends_with("line 20"));
    }
}

/// Match the first line of an actionable install error across the
/// three major package managers. Mattermost trial (round-4) surfaced
/// the failure mode: an `npm error code ETARGET` line buried under
/// EBADENGINE / integrity-skip warnings was missed by the first-8
/// slice.
fn is_priority_install_error_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    // npm: `npm error code <ECODE>`. The code is a short
    // uppercase identifier (ETARGET, E404, EAUTH, ENOENT, EINTEGRITY,
    // ELOCKVERIFY, ERESOLVE, EPERM, EJSONPARSE, ...). Accept any
    // uppercase token — we want this list to grow naturally as npm
    // adds new codes.
    //
    // npm git-dep preparation runs a nested install whose stderr is
    // re-prefixed by the outer process: `npm error npm error code
    // ETARGET`. Strip leading `npm error ` segments before matching.
    let mut probe = trimmed;
    while let Some(rest) = probe.strip_prefix("npm error ") {
        probe = rest.trim_start();
    }
    if let Some(rest) = probe.strip_prefix("code ") {
        let code = rest.split_whitespace().next().unwrap_or("");
        let looks_like_code = code.len() >= 3
            && code
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
        if looks_like_code {
            return true;
        }
        // A failed lifecycle script reports a numeric code (`npm error code 1`),
        // which the rule above rejects for being too short. That sent the
        // excerpt to its first-8-lines fallback, and npm's first eight lines
        // are deprecation warnings, so a `node-sass` build failure was
        // reported as eight paragraphs about `inflight` leaking memory with
        // the actual error nowhere in the message.
        if !code.is_empty() && code.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    // node-gyp's own banner, for the case where npm's `code` line is absent
    // or scrolled past: the first `gyp ERR!` is where a native build's real
    // cause starts.
    if probe.starts_with("gyp ERR!") {
        return true;
    }
    // pnpm: every diagnostic code is `ERR_PNPM_<NAME>`. The marker can
    // appear anywhere on the line (pnpm prefixes with a tag /
    // timestamp depending on log level).
    if line.contains("ERR_PNPM_") {
        return true;
    }
    // yarn 1: `error <pkg>@<v>: <reason>` or `error An unexpected
    // error occurred: ...`. Both shapes show up before the install
    // exits, and either is more useful than the leading
    // `info Visit https://yarnpkg.com/...` chatter.
    if let Some(rest) = trimmed.strip_prefix("error ") {
        if rest.starts_with("An unexpected error") {
            return true;
        }
        if rest.contains('@') && rest.contains(':') {
            return true;
        }
    }
    // yarn 4 / berry: prints `➤ YN<NNNN>:` codes (e.g. `YN0001`).
    if trimmed.starts_with("➤ YN") || trimmed.starts_with("YN") && trimmed.contains(':') {
        // Only match when there's actually a YN code: starts_with("YN") +
        // 4 digits + ":".
        if let Some(after_yn) = trimmed.strip_prefix("➤ YN").or_else(|| trimmed.strip_prefix("YN")) {
            let digits: String = after_yn.chars().take(4).collect();
            if digits.len() == 4 && digits.chars().all(|c| c.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

/// Pattern-match install stderr for known failure modes and return a
/// richer [`ImportError`]. This is pure UX: it never modifies runtime
/// behaviour, and the raw stderr is always preserved in `detail` so the
/// classification cannot hide the underlying cause. Falls back to the
/// original "Dependency install failed" shape when no pattern matches.
fn classify_install_error(
    pm: &str,
    exit_code: Option<i32>,
    stderr: &str,
    fallback_title: &str,
) -> ImportError {
    let head = install_failure_excerpt(stderr);
    let lower = stderr.to_ascii_lowercase();
    let detail = format!(
        "`{pm} install` exited {:?}\n\n{}",
        exit_code,
        head.trim_end(),
    );

    // Yarn Berry's pinned release binary isn't there. `.yarnrc.yml` says
    // `yarnPath: .yarn/releases/yarn-4.x.cjs`; the Corepack/yarn shim reads
    // that, stats the file, and dies before doing anything else.
    //
    // On a folder import this used to mean our own tree was missing it (we
    // pruned all of `.yarn/` — issue #249, fixed in `folder_serve.rs`). It
    // still fires for a repo that gitignores its own release binary. Either
    // way the diagnosis has nothing to do with which package manager to use.
    // The arm exists because its absence sent the agent to npm and then
    // pnpm, burning three of five build attempts, when yarn was right all
    // along.
    // A dependency's own build script failed. The default install path
    // passes `--ignore-scripts`, so this can only happen on the
    // `installCommand` branch, which is verbatim by contract. The author who
    // reached for `installCommand` was almost certainly solving something
    // else (a peer conflict, a custom flag) and did not mean to give up
    // script skipping along with it. `@vueform/multiselect` is the shape: a
    // `--legacy-peer-deps` command, and `node-sass@7` then fails node-gyp
    // because Python 3.12 dropped `distutils`. A design system does not need
    // the native module; the components are `.vue` source.
    if lower.contains("gyp err!")
        || lower.contains("node-pre-gyp")
        || (lower.contains("command failed") && lower.contains("node_modules"))
    {
        return ImportError {
            command: None,
            title: "A dependency's install script failed to build".to_string(),
            detail,
            suggestion: Some(
                "This is a package compiling a native module during install (node-gyp /                  node-pre-gyp), not a problem with the repo's dependency graph. Statecraft's                  default install passes `--ignore-scripts` and never hits this; a custom                  `install.installCommand` is run VERBATIM, so it opts out. Add                  `--ignore-scripts` (or the equivalent) to your command — a design-system                  build compiles the repo's own source and does not need the native binary.                  If you genuinely need install scripts to run, set `install.runInstallScripts:                  true` and drop `installCommand`, so the flag is managed for you."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    if lower.contains(".yarn/releases/") && lower.contains("enoent") {
        return ImportError {
            command: None,
            title: "Yarn's pinned release binary is missing".to_string(),
            detail,
            suggestion: Some(
                "This repo pins Yarn Berry via `yarnPath:` in `.yarnrc.yml`, and the file it \
                 names (`.yarn/releases/yarn-<version>.cjs`) wasn't in the tree Statecraft \
                 built against. Do NOT switch package manager — yarn is the correct one here; \
                 npm can't resolve this repo's `workspace:` deps and pnpm is blocked by its \
                 `packageManager` field. Check that `.yarn/releases/` is committed and not \
                 gitignored (Berry repos normally allow-list it: `.yarn/*` followed by \
                 `!.yarn/releases`). If you're on a Statecraft older than 3.6, update the \
                 desktop app — older versions pruned `.yarn/` from imported folders."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // npm asked to install a `workspace:` dep. npm has no such protocol, so it
    // fails with EUNSUPPORTEDPROTOCOL before touching the network. The package
    // manager is wrong for the repo, not the repo itself, which is the wall an
    // agent hits after being told to "try npm".
    if lower.contains("eunsupportedprotocol") && lower.contains("workspace:") {
        return ImportError {
            command: None,
            title: "npm can't install a workspace: dependency".to_string(),
            detail,
            suggestion: Some(
                "`workspace:*` is a pnpm/yarn protocol that npm doesn't implement, so npm can \
                 never install this repo. Use the package manager the repo itself uses — check \
                 its lockfile (`pnpm-lock.yaml` / `yarn.lock`) and its `package.json` \
                 `packageManager` field — and set `install.packageManager` to match (or drop \
                 the override entirely and let the lockfile decide). If you also need the \
                 workspace root, set `install.installCwd` to the directory holding the lockfile."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm pointed at a directory with no `package.json`. Almost always
    // a wrong `--install-cwd` — fencepost in the user's `../`-counting,
    // typo, or pointing the wrong direction in a monorepo.
    if lower.contains("err_pnpm_no_pkg_manifest")
        || (lower.contains("no package.json") && lower.contains("/"))
    {
        return ImportError {
            command: None,
            title: "No package.json at install-cwd".to_string(),
            detail,
            suggestion: Some(
                "The folder that `install.installCwd` in `statecraft.yaml` \
                 points at has no `package.json`. Correct the relative path \
                 and run `statecraft design-system rebuild <workspace>/<slug>`. \
                 Tip: it should resolve to the directory containing your \
                 lockfile (npm/yarn) or `pnpm-workspace.yaml` (pnpm)."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm / yarn `catalog:` deps. Resolved at workspace root only — if
    // the user pointed install at a non-workspace dir this fails with a
    // catalog error. Only error lines count: a repo that uses catalogs prints
    // `catalog:` in progress output that failed for another reason, such as a
    // pnpm version the repo does not accept.
    if lower.contains("invalid version: catalog:")
        || lower.contains("unsupported url type \"catalog:\"")
        || lower.contains("err_pnpm_catalog")
        || lower.lines().any(|line| {
            line.contains("catalog:") && (line.contains("err_pnpm") || line.contains("error") || line.contains("err!"))
        })
    {
        return ImportError {
            command: None,
            title: "Catalog dependencies did not resolve".to_string(),
            detail,
            suggestion: Some(
                "`catalog:` dependencies resolve only from the workspace root, \
                 the folder with `pnpm-workspace.yaml`. Set `install.installCwd` \
                 in statecraft.yaml to that folder, for example `..`."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // workspace:* protocol. Same general fix as catalog: deps.
    if lower.contains("workspace:") && lower.contains("not found") {
        return ImportError {
            command: None,
            title: "workspace:* dep didn't resolve".to_string(),
            detail,
            suggestion: Some(
                "`workspace:*` refs need the install to run at the \
                 workspace root. Re-run with --install-cwd pointing there."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm's packageManager strict check. pnpm ≥9.3 bails before installing
    // anything when a `package.json` (it walks UP from cwd, so possibly a
    // workspace root) pins a different manager. We pass
    // `--config.package-manager-strict=false` on the direct-pnpm path, so
    // hitting this means an older pnpm that doesn't know the flag, or an
    // invocation that bypassed install_deps (custom installCommand).
    // Message varies by pnpm version: some append "…because package.json has
    // a \"packageManager\" field", some stop at the manager name. The leading
    // phrase is stable across versions.
    if lower.contains("this project is configured to use") {
        return ImportError {
            command: None,
            title: "Repo's `packageManager` field blocks the override".to_string(),
            detail,
            suggestion: Some(
                "Your manifest forces a package manager that differs from the \
                 repo's `packageManager` field, and pnpm's strict check refused \
                 to run. Statecraft normally disables that check automatically \
                 (`--config.package-manager-strict=false`); if you're using a \
                 custom `install.installCommand`, add that flag to it (or set \
                 `package-manager-strict=false` in `.npmrc`). Otherwise update \
                 pnpm — versions that enforce the check also understand the flag."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Registry 404 / no-matching-version on a dependency. In a monorepo
    // subpackage installed standalone, this is almost always an unpublished
    // internal workspace package listed with a plain version string (often
    // `^0.0.x`); it only resolves inside the workspace, never from the
    // registry. (primer/react: `@primer/doc-gen@^0.0.1`,
    // `rollup-plugin-import-css@^0.0.0`.) The raw registry 404 gives the
    // user nothing actionable, so name the likely cause and the flag.
    if lower.contains("err_pnpm_fetch_404")
        || lower.contains("err_pnpm_no_matching_version")
        || (lower.contains("404") && lower.contains("not found") && lower.contains("registry"))
        || lower.contains("no matching version found for")
    {
        return ImportError {
            command: None,
            title: "A dependency doesn't exist on the registry".to_string(),
            detail,
            suggestion: Some(
                "The failing package (named in the error above) most likely \
                 only exists INSIDE this repo's monorepo workspace — internal \
                 packages with placeholder versions (`^0.0.x`) are never \
                 published, so a standalone subpackage install 404s on them. \
                 Re-run with `--install-cwd <workspace-root>` (the directory \
                 with `pnpm-workspace.yaml` or the root `package.json`'s \
                 `workspaces` field), plus `--workspace-build-cmd` if siblings \
                 must build first. If the package is instead on a private \
                 registry, configure `.npmrc` auth for its scope."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Yarn Berry's CLI parser (clipanion) says "Unknown Syntax Error: Command
    // not found; did you mean one of:" when the subcommand or its flags don't
    // parse, even though the binary ran fine. That string used to fall
    // straight into the "`yarn` not installed on this machine" arm below,
    // which told the user to install Corepack and told the agent to change
    // package manager, neither of which relates to the actual fault.
    // Observed live on `yarn workspaces focus <pkgs> --production=false`
    // (Berry wants `--no-production`; `--production=false` is not a valid
    // form).
    //
    // Check this before the missing-binary arm; it is the more specific match.
    if lower.contains("unknown syntax error")
        || (lower.contains("command not found") && lower.contains("did you mean one of"))
    {
        return ImportError {
            command: None,
            title: "Install command isn't valid for this package manager".to_string(),
            detail,
            suggestion: Some(format!(
                "{pm} ran, then rejected the command line it was given — this is a \
                 syntax problem in `installCommand`, NOT a missing package manager, \
                 and switching package manager will not help. Check the subcommand \
                 and the flag forms against the usage line above. The common one: \
                 Yarn Berry takes `--no-production`, not `--production=false`, and \
                 rejects `--ignore-optional` outright (that is Yarn 1 only)."
            )),
            log_path: None,
        };
    }

    // The package manager crashed inside its own code rather than reporting a
    // problem with the repo. This must sit ahead of the "not installed on
    // this machine" arm below: a raw Node stack trace carries no
    // `command not found` marker, but it can carry a `no such file or
    // directory` line from deep inside the crash and would then be
    // classified as a missing binary, even though the binary is present and
    // running.
    // Keep the signature in sync with the retry in `install_deps` /
    // `run_install_command`.
    if is_package_manager_store_corruption(stderr) {
        return ImportError {
            command: None,
            title: format!("{pm}'s package store is corrupt on this machine"),
            detail: install_failure_excerpt(stderr),
            suggestion: Some(format!(
                "This is NOT a problem with the repo, and NOT a broken {pm} version — the crash                  is in {pm}'s content-addressable store, which every project on this machine                  shares, and it reproduces on every {pm} version. Statecraft's pinned-version                  retry cannot help and neither can any change to the entry, install scoping or                  lockfile flags.\n\n                 Repair the store, then re-run: `{pm} store prune` rebuilds it (it is a cache, so                  nothing is lost beyond the download time). If that doesn't clear it, move the                  store directory aside — `{pm} store path` prints where it is — and let it                  rebuild from scratch.\n\n                 Do NOT add a `packageManager` field to pin a different version to work around                  this: the next version crashes in the same place."
            )),
            log_path: None,
        };
    }
    if is_package_manager_internal_crash(stderr) {
        let lkg = corepack_last_known_good();
        let mut suggestion = format!(
            "This is a broken build of {pm} itself, not a problem with the repo — the stack \
             trace above is inside {pm}'s own code, not in any project file. Statecraft has \
             already retried once with a pinned known-good version and that failed too, so \
             changing the entry, the install scoping or the lockfile flags will not help.\n\n\
             The version is chosen by whatever the machine has cached, not by the repo. The \
             durable fix is to name one: add `\"packageManager\": \"{pm}@<version>\"` to the \
             repo's package.json, which every package manager and Corepack honour."
        );
        if let Some(lkg) = lkg {
            // This file pinned the broken version, is never re-checked once
            // written, and deleting it is the whole repair, so name it
            // directly instead of leaving the reader to find it.
            suggestion.push_str(&format!(
                "\n\nThis machine's Corepack is pinned by its Last Known Good file, currently \
                 {lkg}. Corepack consults that file ahead of any registry lookup and never \
                 re-checks it, so a version cached once stays pinned indefinitely. \
                 `corepack install -g {pm}@<version>` repoints it; deleting \
                 `lastKnownGood.json` resets it."
            ));
        }
        return ImportError {
            command: None,
            title: format!("`{pm}` crashed inside its own code"),
            detail,
            suggestion: Some(suggestion),
            log_path: None,
        };
    }

    // The repo's `packageManager` pin fetched a version this machine cannot
    // execute (issue #287). pnpm's self-switcher downloads the pinned release
    // and runs it; when what lands is a shim with no shebang, the exec fails
    // `ENOEXEC` and names the shim under `~/.cache`, which says nothing about
    // the pin that asked for it. Placed ahead of the missing-binary arm below,
    // whose "no such file or directory" match is broad enough to swallow this.
    if lower.contains("enoexec") || lower.contains("exec format error") {
        return ImportError {
            command: None,
            title: format!("`{pm}` could not run the version this repo pins"),
            detail,
            suggestion: Some(
                "The repo's `packageManager` field in `package.json` names a version \
                 the local package manager fetched but cannot execute. Statecraft \
                 already chooses the package-manager version itself and passes \
                 `--config.manage-package-manager-versions=false` to stop the \
                 self-switcher re-fetching, so seeing this means the switcher ran \
                 anyway — most likely from a custom `install.installCommand`, which \
                 takes over the whole install line. Add the same flag there, or set \
                 `install.packageManager` and drop the custom command."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // PM binary missing on PATH. Either install spawned (got an exit
    // code) and the wrapper PM bailed, or the spawn itself failed with
    // ENOENT. Match both shapes.
    if lower.contains("command not found")
        || lower.contains("no such file or directory (os error 2)")
        || (lower.contains("not recognized") && lower.contains("command"))
    {
        return ImportError {
            command: None,
            title: format!("`{pm}` not installed on this machine"),
            detail,
            suggestion: Some(format!(
                "Statecraft tried to provision {pm} via Corepack and couldn't. \
                 Install Corepack once (`npm install -g corepack && corepack \
                 enable`) — it supplies yarn/pnpm on demand — or install {pm} \
                 directly, then re-run. Or name a different package manager \
                 in `install.packageManager` in `statecraft.yaml`."
            )),
            log_path: None,
        };
    }

    // Registry auth — npm/pnpm/yarn all use these codes.
    if lower.contains("e401") || lower.contains("eneedauth") || lower.contains("401 unauthorized")
    {
        return ImportError {
            command: None,
            title: "Registry auth required".to_string(),
            detail,
            suggestion: Some(format!(
                "One of your dependencies lives on a private registry that needs auth. \
                 If the same packages are published on public npm at matching versions — \
                 which is common for a company design system whose `.npmrc` routes its own \
                 scope internally — redirect the scope instead of finding a token:\n\n\
                 \x20 install:\n\
                 \x20   registry:\n\
                 \x20     \"@yourscope\": https://registry.npmjs.org/\n\n\
                 {}\
                 Otherwise set up `.npmrc` (or `.yarnrc.yml` / `bunfig.toml`) with the right \
                 `_authToken` and re-run.",
                // Don't send someone to a key their manager will ignore. A
                // scoped entry is only deliverable on the command line for npm
                // and pnpm; see `registry_support_warnings`.
                if matches!(
                    PackageManager::from_str_opt(pm),
                    Some(PackageManager::Yarn) | Some(PackageManager::Bun)
                ) {
                    format!(
                        "That key takes a scope for npm and pnpm only — {pm} has no \
                         command-line form for it, so a scoped entry would be ignored. \
                         Either add `install.packageManager: npm` alongside it, or put the \
                         redirect in your repo's own {} instead.\n\n",
                        if pm == "yarn" { "`.yarnrc.yml`" } else { "`bunfig.toml`" },
                    )
                } else {
                    String::new()
                },
            )),
            log_path: None,
        };
    }

    // Yarn 4's engines-node check has a different stderr shape from pnpm's
    // `ERR_PNPM_UNSUPPORTED_ENGINE`: Yarn 4 prints `The current Node version
    // vX does not satisfy the required version Y` and bails before the
    // resolution step. The round-3 rocketchat trial hit this hard: their
    // package.json pins node 22.22.2 exactly, the daemon was running on
    // node 25, and the generic "Install failed" fallback didn't surface
    // the version mismatch.
    if lower.contains("does not satisfy the required version") {
        return ImportError {
            command: None,
            title: "Repo pins a Node version the daemon doesn't have".to_string(),
            detail,
            suggestion: Some(
                "Yarn 4's engines.node check rejected the daemon's Node version. \
                 The stderr above names both the required and the installed \
                 versions. Install the required version via your version manager \
                 (`nvm install <v> && nvm alias default <v>`, `fnm install <v>`, \
                 or `volta install node@<v>`) and restart the tray so it picks \
                 the new Node up. Short-circuit for one-off testing: set \
                 `install.installCommand` in your `statecraft.yaml` to \
                 `PATH=\"$HOME/.nvm/versions/node/v<v>/bin:$PATH\" yarn install`."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Yarn 1 cache lookup failed on a platform-specific optional dep.
    // Round-3 dashy trial: Yarn 1 tried to fetch
    // `@rollup/rollup-openbsd-x64` (irrelevant on macOS) and hit an
    // ENOENT on its own `.yarn-tarball.tgz` cache entry. Known Yarn 1
    // bug — gracefully skipping a platform-mismatched optional dep is
    // a Yarn-4-era feature. The `--ignore-optional` workaround is
    // benign on macOS / Linux dev machines.
    if lower.contains(".yarn-tarball.tgz") && lower.contains("enoent") {
        return ImportError {
            command: None,
            title: "Yarn 1 cache miss on a platform-optional dep".to_string(),
            detail,
            suggestion: Some(
                "Yarn 1 tried to download a platform-specific optional dep \
                 (look for `rollup-{os}-{arch}` or similar in the stderr above) \
                 and hit a cache lookup ENOENT — a known Yarn-1 bug. Workaround: \
                 set `install.installCommand: yarn install --ignore-optional` in \
                 your `statecraft.yaml` — `--ignore-optional` skips the \
                 platform-mismatched deps cleanly. Phase 4B of the round-3 \
                 followup auto-applies this for yarn.lock v1 repos."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // npm 11 arborist crash on `Link.matches`: a known bug in npm 11's
    // dedup pass that fires on dep trees that mix root-installed
    // packages with would-be-deduped Links (often around platform-
    // specific optional deps like rollup's native binaries on Node
    // 22+). Stack trace shows
    // `TypeError: Cannot read properties of null (reading 'matches')`
    // at `@npmcli/arborist/lib/node.js:1184 Link.matches`. npm exits 1
    // before installing anything. The repo remains installable: pnpm
    // and yarn don't share arborist and resolve the same tree cleanly.
    // Surfaced 2026-05 by demo-stripe-macaron in the CSS-engine sweep.
    if pm == "npm"
        && lower.contains("cannot read properties of null")
        && lower.contains("matches")
    {
        return ImportError {
            command: None,
            title: "npm 11 arborist bug (Link.matches null)".to_string(),
            detail,
            suggestion: Some(
                "This is a known npm 11 bug: arborist's dedup pass crashes \
                 on certain dep trees (typically those that pull rollup's \
                 platform-optional native binaries). Your repo IS installable \
                 — pnpm and yarn don't share arborist and resolve the same \
                 package.json cleanly. Switch the package manager Statecraft \
                 uses for THIS design system by setting \
                 `install.packageManager: pnpm` (or `yarn`) in your \
                 `statecraft.yaml`. Corepack ships with Node 22+ so `pnpm` works \
                 without a separate install. The change only affects \
                 Statecraft's build; your own dev workflow is untouched \
                 unless you commit a lockfile."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // npm 11 `ruleset`-undefined arborist crash: a second known npm 11
    // resolver bug (`Cannot read properties of undefined (reading
    // 'ruleset')`) that fires on lockfile-less repos pinning
    // `packageManager: npm@11`. Unlike the `Link.matches` arm above, the
    // repo install auto-retries this with pnpm (see `install_deps` +
    // `run_repo_pnpm_fallback_install`), so reaching this classifier arm
    // means either that the pnpm retry also failed, or that npm failed
    // somewhere the retry doesn't cover (e.g. spawn). Either way the
    // user/agent has already had pnpm tried for them, so the suggestion
    // must not tell them to "switch to pnpm". Signature kept in sync via
    // `is_npm11_ruleset_bug`.
    if pm == "npm" && is_npm11_ruleset_bug(stderr) {
        return ImportError {
            command: None,
            title: "npm 11 resolver bug (ruleset undefined)".to_string(),
            detail,
            suggestion: Some(
                "This is a known npm 11 arborist bug — npm crashes resolving \
                 the dep tree before installing anything. Statecraft already \
                 auto-retries this install with pnpm (which doesn't share \
                 npm's resolver); if you're seeing this error, that pnpm \
                 retry ALSO failed — so the problem is no longer npm itself. \
                 Read the install log linked below for pnpm's actual error \
                 (a genuinely missing/unresolvable dependency, a private \
                 registry that needs auth, or a Node-version mismatch are the \
                 usual culprits)."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // EEXIST during the link step. Yarn 4 emits this when a
    // workspace symlink already exists at the target — usually the
    // residue of an aborted parallel install (the install retry-thrash
    // bug we fixed in Phase 3A). With the per-slug build lock that
    // path is harder to hit, but stale state from before the fix can
    // still trip it once. Surface the cleanup recipe.
    if (lower.contains("eexist") && lower.contains("symlink"))
        || (lower.contains("while persisting") && lower.contains("symlink"))
    {
        return ImportError {
            command: None,
            title: "Stale workspace symlinks in node_modules".to_string(),
            detail,
            suggestion: Some(
                "An EEXIST symlink error during the install's link step usually \
                 means a prior install was aborted partway through and left \
                 stale entries in `node_modules/`. Cleanest fix: `rm -rf \
                 node_modules` in the repo, then re-trigger the build by \
                 touching the entry file. If this keeps happening it indicates \
                 two installs racing — file a bug; the per-slug build lock \
                 should prevent it."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Postinstall script blew up.
    if lower.contains("elifecycle") || lower.contains("postinstall") {
        return ImportError {
            command: None,
            title: "Postinstall script failed".to_string(),
            detail,
            suggestion: Some(
                "A package's postinstall hook errored. Once you've \
                 finished install manually, set `install.skipInstall: true` \
                 in `statecraft.yaml` and run `statecraft design-system \
                 rebuild <workspace>/<slug>`, so the daemon doesn't try \
                 again."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // pnpm engines.node mismatch. The repo pins a specific Node major
    // via `engines.node` but the daemon is running under a different
    // Node. Round-2 onboarding hit this on rallly (pinned 24, daemon
    // running 25). pnpm halts cleanly here; npm and yarn typically
    // warn rather than fail, so the pattern is pnpm-specific.
    if lower.contains("err_pnpm_unsupported_engine") {
        // pnpm names what it wanted, such as `wanted: {"pnpm":"12.3.4"}`. A
        // package-manager pin is not a Node problem.
        if let Some(wanted) = pnpm_wanted_engines(&lower) {
            if let Some(version) = wanted.get("pnpm").filter(|_| !wanted.contains_key("node")) {
                return ImportError {
                    command: None,
                    title: "Repo pins a pnpm version".to_string(),
                    detail,
                    suggestion: Some(
                        if version.chars().all(|c| c.is_ascii_digit() || c == '.') {
                            format!(
                                "The repo's `engines` asks for pnpm {version}. Statecraft does not read `engines`. \
                                 Set `install.packageManager: pnpm@{version}` in statecraft.yaml to run that version."
                            )
                        } else {
                            format!(
                                "The repo's `engines` asks for pnpm `{version}`. Statecraft does not read `engines`. \
                                 Set `install.packageManager` in statecraft.yaml to `pnpm@` followed by an exact \
                                 version in that range."
                            )
                        },
                    ),
                    log_path: None,
                };
            }
        }
        return ImportError {
            command: None,
            title: "Repo pins a Node version the daemon doesn't have".to_string(),
            detail,
            suggestion: Some(
                "This repo's `engines.node` pins a Node major different \
                 from the one the daemon is running on. Install the \
                 expected Node version (e.g. via `fnm install <v>` / \
                 `nvm install <v>` / `volta install node@<v>`) and \
                 restart the tray so it picks the new Node up. The \
                 stderr above shows both the expected and actual \
                 versions."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Yarn 1 hit a Berry-pinned `packageManager` field. The user's
    // package.json declares `packageManager: yarn@<modern-version>`
    // (Corepack contract), but the daemon shelled out to whatever
    // `yarn` is on PATH — which on most macOS dev boxes is yarn 1.x.
    // Yarn 1 prints a specific error pointing at Corepack. We can't
    // (yet) honour the field automatically, but a clear hint is much
    // better than the fallthrough.
    if lower.contains("corepack must currently be enabled")
        || (lower.contains("\"packagemanager\"") && lower.contains("corepack"))
    {
        return ImportError {
            command: None,
            title: "Repo's packageManager field needs Corepack".to_string(),
            detail,
            suggestion: Some(
                "This repo's `packageManager` in package.json pins a \
                 modern Yarn (Berry / yarn@4.x) that's only invokable \
                 via Corepack — but the daemon ran the system `yarn`, \
                 which is yarn 1.x. Run `corepack enable` once on this \
                 machine, then restart the tray. The Node distribution \
                 ships Corepack since 16.9 / 14.19."
                    .to_string(),
            ),
            log_path: None,
        };
    }

    // Fallthrough: no known pattern matched. Surface the captured
    // stderr head in `detail` so `_status.md` is self-sufficient even
    // when the classifier doesn't recognise the failure mode. Without
    // this the user sees `pnpm install exited Some(1)` and has nowhere
    // to go for diagnosis.
    //
    // For npm-specific fallthroughs we also suggest pnpm. npm 11 on Node 22+
    // has a growing list of resolver bugs (the arborist `Link.matches` and
    // `ruleset`-undefined crashes classified above, ETARGET cascades on
    // semver-leading caret ranges, the Invalid Version rollup-native-deps
    // issue) that pnpm and yarn navigate cleanly, because they don't share
    // arborist. Switching is one CLI call and doesn't touch the user's authored
    // package.json; Statecraft generates its own lockfile alongside.
    //
    // Two npm bugs self-heal via auto-retry rather than this hint:
    //   - the Invalid Version rollup-native-deps issue also hits the
    //     scratch toolchain install (Statecraft's own Vite deps), which
    //     is hardcoded to npm and can't switch via repo config, so it is
    //     retried with pnpm in `ensure_scratch_toolchain`
    //     (`is_npm_arborist_invalid_version`);
    //   - the npm 11 `ruleset` crash hits the repo install and is
    //     retried with pnpm in `install_deps` (`is_npm11_ruleset_bug` +
    //     `run_repo_pnpm_fallback_install`).
    // Keep those signatures in sync with their retry branches if the npm
    // bug text shifts.
    //
    // A third case self-heals the same way but is not npm-specific, and must
    // not suggest another manager: a package manager crashing inside its own
    // code (`is_package_manager_internal_crash`). There the version is broken
    // rather than the choice of tool, so it is retried with a pinned version in
    // both `install_deps` and `run_install_command`, and classified before the
    // "not installed on this machine" arm.
    //
    // The suggestion is also withheld when the repo has already told us which
    // manager it requires. A repo that pins `packageManager` or uses
    // `workspace:` deps has exactly one package manager that can install it,
    // and the suggestion would otherwise read as authoritative. The Twenty CRM
    // import (issue #249) spent three of its five attempts moving away from
    // the yarn it needed.
    let repo_pins_a_package_manager =
        lower.contains("\"packagemanager\"") || lower.contains("workspace:");
    let fallback_suggestion = if pm == "npm" && !repo_pins_a_package_manager {
        "Install failed but didn't match a known pattern. The first \
         8 lines of stderr above usually tell you what's wrong; the \
         full log lives at the path printed below.\n\nIf the demo's \
         package.json installs cleanly with pnpm or yarn outside \
         Statecraft, switch the package manager Statecraft uses by setting \
         `install.packageManager: pnpm` (or `yarn`) in your `statecraft.yaml`. \
         npm 11 on Node 22+ has known resolver bugs that \
         pnpm/yarn don't share; switching is the standard workaround \
         and only affects Statecraft's build."
            .to_string()
    } else if pm == "npm" {
        "Install failed but didn't match a known pattern. The first \
         8 lines of stderr above usually tell you what's wrong; the \
         full log lives at the path printed below.\n\nNote that this repo \
         pins its own package manager (a `packageManager` field, or \
         `workspace:` deps that only pnpm/yarn understand), so switching \
         package managers is NOT the fix here — match what the repo declares."
            .to_string()
    } else {
        "Install failed but didn't match a known pattern. The first \
         8 lines of stderr above usually tell you what's wrong; the \
         full log lives at the path printed below."
            .to_string()
    };
    ImportError {
        command: None,
        title: fallback_title.to_string(),
        detail,
        suggestion: Some(fallback_suggestion),
        log_path: None,
    }
}

async fn run_vite_build(
    repo_root: &Path,
    install_cwd: &Path,
    scratch: &Path,
    // Needed only so a missing-export report can name an inline shim by the
    // alias the author wrote (`#imports`) rather than by our scratch filename.
    aliases: &[BundleAlias],
    // `build.extraPackages` names. Threaded for the same reason `aliases` is:
    // so an unresolved-import report can tell "the repo is missing this" from
    // "you declared it, the scratch has it, and it still didn't resolve"
    // (issue #263).
    extra_packages: &std::collections::BTreeSet<String>,
    // `LiveBundleSpec::sourcemap`. Passed to the generated config through the
    // environment rather than baked into its text, so the config bytes stay
    // identical build-to-build and the scratch re-verify snapshot keeps
    // meaning what it says.
    sourcemap: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<Vec<BuildWarning>, ImportError> {
    // Cached workspace-graph parse so build-error classification can
    // recognise subpaths of sibling packages and surface the
    // workspace-build-cmd remediation instead of a misleading
    // `npm install <pkg>/<subpath>`. None if the repo isn't inside a
    // pnpm / yarn / npm workspace.
    let workspace = super::workspace::find_workspace_root(repo_root);
    let config_path = scratch.join("vite.config.mjs");
    let log_path = scratch.join("build.log");

    // Run the scratch-local vite binary directly rather than via npx, so we
    // pick the version we installed into scratch/node_modules rather than
    // whatever vite the user has globally or in the repo. cwd is the repo root
    // so upward node_modules resolution still reaches the user's component
    // deps. `node_manager::build_command` wraps the vite invocation with the
    // user's version manager when the repo pins a Node that doesn't match the
    // daemon's, so the vite script's `#!/usr/bin/env node` shebang resolves to
    // the wrapped Node.
    let vite_bin = scratch.join("node_modules/.bin/vite");
    let vite_bin_str = vite_bin.to_string_lossy();
    let mut cmd = crate::node_manager::build_command(&vite_bin_str, install_cwd);
    cmd.args(["build", "-c"])
        .arg(&config_path)
        .current_dir(repo_root);
    if sourcemap {
        cmd.env("STATECRAFT_EMIT_SOURCEMAP", "1");
    }
    // Wire `Module.globalPaths` to include pnpm's hoisted-transitives layer at
    // `<install_cwd>/node_modules/.pnpm/node_modules`. Any build-time tool that
    // uses `require()` anchored at a demo-source path needs this: the eval
    // fallback chain walks up from the source file's location and then consults
    // `Module.globalPaths` for unresolved bare specifiers. Standalone pnpm
    // builds get it for free, because Node's entry-script walk-up adds the
    // demo's `.pnpm/node_modules` to `globalPaths` automatically when the entry
    // script (`<demo>/node_modules/.bin/vite`) lives under that tree.
    // Statecraft runs the scratch's vite, so the entry script's walk-up points
    // at the scratch's node_modules and the demo's hoist layer is invisible.
    // Without this, macaron's vanilla-extract eval fails to resolve
    // `@vanilla-extract/css/adapter` from
    // `<demo>/src/components/extracted_*.css.ts` (surfaced 2026-05 by
    // demo-stripe-macaron). For npm-style installs the path doesn't exist and
    // Node ignores it. NODE_PATH supports multiple entries separated by `:`
    // (Unix) or `;` (Windows).
    let pnpm_hoist = install_cwd.join("node_modules/.pnpm/node_modules");
    if let Some(existing) = std::env::var_os("NODE_PATH") {
        let mut combined = std::ffi::OsString::from(pnpm_hoist);
        #[cfg(unix)]
        combined.push(":");
        #[cfg(not(unix))]
        combined.push(";");
        combined.push(existing);
        cmd.env("NODE_PATH", combined);
    } else {
        cmd.env("NODE_PATH", pnpm_hoist);
    }
    // Wall-clock cap on the vite build. Round-3 excalidraw trial saw a
    // vite child silently OOM on a 27 MB bundle transformation; the
    // parent's `wait_with_output` then waited forever on the dead
    // child's pipe and the daemon's "Building (build · 0s)" marker
    // never advanced. 10 min is generous enough for any realistic
    // first-time bundle (Excalidraw published in 7s, even huge
    // monorepos finish in a couple of minutes); a hang past that is
    // almost certainly a dead child rather than a slow one.
    const VITE_BUILD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);
    let output = crate::process_registry::output_grouped_with_timeout(
        cmd,
        registry,
        Some(VITE_BUILD_TIMEOUT),
    )
    .await
    .map_err(|e| {
        if e.kind() == std::io::ErrorKind::TimedOut {
            ImportError {
                command: None,
                title: "Vite build timed out".to_string(),
                detail: format!(
                    "Vite build did not finish within {VITE_BUILD_TIMEOUT:?}. \
                     The child process (and its sass-embedded grandchildren) have \
                     been terminated. The most likely cause is an OOM mid-bundle \
                     — a huge component graph transforming into a 25+ MB bundle \
                     can spike memory past Node's default heap (~4 GB) and crash \
                     silently. The build log at the path below may show how far \
                     the transform got."
                ),
                suggestion: Some(
                    "Try raising Node's heap with `NODE_OPTIONS=--max-old-space-size=8192` \
                     (set it in your shell before launching the tray). If the \
                     bundle is genuinely huge (e.g. Excalidraw), externalising \
                     heavy deps via the YAML's `additionalModules:` reduces what \
                     vite has to inline. Inspect `<scratch>/dist/bundle.js` after \
                     a successful build to see where the bytes go."
                        .to_string(),
                ),
                log_path: None,
            }
        } else {
            ImportError::plain(
                "Couldn't spawn vite build",
                format!(
                    "Failed to execute {}: {e}. The build toolchain may have failed to install into the scratch directory.",
                    vite_bin.display()
                ),
            )
        }
    })?;

    // Persist the combined log for the UI to surface.
    let mut log = String::new();
    log.push_str("=== stdout ===\n");
    log.push_str(&String::from_utf8_lossy(&output.stdout));
    log.push_str("\n=== stderr ===\n");
    log.push_str(&String::from_utf8_lossy(&output.stderr));
    let _ = fs::write(&log_path, &log);

    if !output.status.success() {
        // Our own marker first: it cannot false-positive (nothing else writes
        // `SC_MISSING_EXPORT`), and it carries the complete set of missing
        // names, where every text-matching arm below would report at most one.
        let classified = build_errors::missing_exports(&log, aliases, scratch)
            .or_else(|| build_errors::classify(&log, workspace.as_ref(), extra_packages))
            .unwrap_or_else(|| {
            // Fallback: surface the actual error inline so `_status.md` is
            // self-sufficient. Without this, agents see `Vite exited with
            // status Some(1)` and have to open the log file at `log_path`
            // themselves, which breaks the contract that `_status.md` says what
            // failed.
            //
            // No pattern matched, so this excerpt is the whole message the
            // agent gets, and the 25-line/2KB cap that suits a classified error
            // is too small. Widen it, and when the excerpt finder matched
            // nothing at all (the bare `Vite exited with status Some(1)` case),
            // fall back to the raw tail.
            let excerpt = {
                let e = extract_error_excerpt_capped(&log, 60, 8192);
                if e.is_empty() {
                    tail_lines(&strip_ansi(&log), 40)
                } else {
                    e
                }
            };
            let detail = if excerpt.is_empty() {
                format!("Vite exited with status {:?}.", output.status.code())
            } else {
                format!(
                    "Vite exited with status {:?}.\n\n{}",
                    output.status.code(),
                    excerpt,
                )
            };
            ImportError {
                command: None,
                title: "Vite build failed".to_string(),
                detail,
                suggestion: Some(
                    "Common fixes: missing peer dep, an unsupported import (use `--alias`), or a TS error in one of the re-exported components. The full Vite output is in the log file referenced below.".to_string(),
                ),
                log_path: Some(log_path.clone()),
            }
        });
        return Err(ImportError {
            log_path: Some(log_path),
            ..classified
        });
    }

    // The build succeeded, which is when an ambiguous star re-export does its
    // damage: the name is gone from the bundle and nothing else will mention it
    // (issue #261). Everything above this line runs only on failure, so this is
    // the one place a green-build rollup warning reaches the author.
    Ok(build_errors::namespace_conflict_warning(&log)
        .into_iter()
        .collect())
}

/// Extract the actionable lines from a captured Vite build log so they
/// can be inlined into `ImportError::detail`. Strategy:
///   1. Strip ANSI escape codes (Vite emits coloured output, which makes
///      `_status.md` ugly and harder to grep).
///   2. Walk lines until we hit the first error marker
///      (`error`, `Error`, `failed`, `✗`, `x Build`).
///   3. Collect that line + the next ~25 lines as context, dropping
///      stack-frame lines (`    at fn (file:///…)`) which are very long
///      and rarely useful.
///   4. Cap total length at 2 KiB so a runaway log can't blow up the
///      Backend `DesignSystemStatus` row or the on-disk `_status.md`.
///
/// Returns an empty string when nothing matches — the caller then prints
/// only the exit code, which is the previous behaviour.
#[cfg_attr(not(test), allow(dead_code))]
fn extract_error_excerpt(log: &str) -> String {
    extract_error_excerpt_capped(log, 25, 2048)
}

/// Last `n` lines of `s`, for the unclassified fallback, where any text at
/// all is more useful than a bare exit code.
/// The useful part of a failed build's log: the error lines if any, else the
/// last 40 lines.
pub(super) fn error_excerpt(log: &str) -> String {
    let e = extract_error_excerpt_capped(log, 60, 8192);
    if e.is_empty() {
        tail_lines(&strip_ansi(log), 40)
    } else {
        e
    }
}

fn tail_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n").trim().to_string()
}

/// As [`extract_error_excerpt`], with the caps supplied. A classified error
/// wants the tight default; the unclassified fallback wants more, because
/// there the excerpt is the entire message rather than a supplement to a
/// hand-written diagnosis.
fn extract_error_excerpt_capped(log: &str, max_lines: usize, max_bytes: usize) -> String {

    // Cheap ANSI-strip: drop `\x1b[…m` runs. Vite/Rollup only use the
    // colour SGR family so this catches everything we care about
    // without pulling in a regex crate.
    let stripped: String = strip_ansi(log);

    fn is_error_line(line: &str) -> bool {
        let t = line.trim_start();
        t.starts_with("error")
            || t.starts_with("Error")
            || t.starts_with("✗")
            || t.starts_with("x Build")
            || t.contains("Build failed")
            || t.contains("failed to resolve")
            || t.contains("Could not resolve")
    }

    let lines: Vec<&str> = stripped.lines().collect();
    let start = match lines.iter().position(|l| is_error_line(l)) {
        Some(i) => i,
        None => return String::new(),
    };

    let mut out = String::new();
    let mut kept = 0;
    for line in lines.iter().skip(start) {
        if kept >= max_lines {
            out.push_str("(log truncated — see full log file referenced below)\n");
            break;
        }
        // Drop V8 stack frames — they balloon the message without
        // explaining what broke.
        let trimmed = line.trim_start();
        if trimmed.starts_with("at ")
            && (trimmed.contains("(file://") || trimmed.contains("(node:"))
        {
            continue;
        }
        if out.len() + line.len() + 1 > max_bytes {
            out.push_str("(log truncated — see full log file referenced below)\n");
            break;
        }
        out.push_str(line);
        out.push('\n');
        kept += 1;
    }
    out.trim_end().to_string()
}

/// Drop ANSI Select Graphic Rendition (SGR) escape sequences — `\x1b[…m`.
/// Cheap state machine, no regex. Keeps every other byte verbatim.
fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            // Skip until the SGR terminator `m` (or any other final byte
            // 0x40..=0x7e — be liberal so a malformed sequence doesn't
            // eat the rest of the log).
            i += 2;
            while i < bytes.len() {
                let b = bytes[i];
                i += 1;
                if (0x40..=0x7e).contains(&b) {
                    break;
                }
            }
            continue;
        }
        // UTF-8 safe byte-by-byte append: out is built char-by-char via
        // chars() instead of pushing raw bytes to avoid splitting code points.
        out.push(input[i..].chars().next().unwrap_or('\0'));
        i += input[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
    }
    out
}

// =====================================================================
// Local-source bundle path (Phase 3 of the `kind: live` proposal).
//
// Re-uses the same scratch + Vite + install machinery as `build_bundle`,
// but driven by an explicit entry file (the engineer's barrel) plus an
// optional `frameComponent` wrapper, instead of the importer's auto-walk
// of components dirs. The scratch dir is `<repo>/.statecraft-live-build/<slug>/`.
// The daemon builds there, then moves the results out of the repo and removes
// the rest (`move_live_build_out_of_repo`).
// =====================================================================

pub const LIVE_SCRATCH_DIR: &str = ".statecraft-live-build";
/// Scratch base for `statecraft publish` (CI). Was a bare literal in
/// `publish.rs` until the scratch location became a computed thing.
pub const CI_SCRATCH_DIR: &str = ".statecraft-ci-build";

/// Resolve the manifest's `install.installCwd` against the repo root.
///
/// `None` means the repo root itself. The value may walk up via `../`, which
/// is a legitimate monorepo shape: a subpackage manifest makes `repo_root`
/// the subpackage, and `..` reaches the workspace root where the lockfile
/// lives. Existence was validated at init time; if it's gone now, surface a
/// clean error rather than letting `Command::current_dir` fail obscurely.
pub fn resolve_install_cwd(repo_root: &Path, rel: Option<&str>) -> Result<PathBuf, ImportError> {
    match rel {
        Some(rel) => {
            let abs = repo_root.join(rel);
            abs.canonicalize().map_err(|e| ImportError {
                command: None,
                title: "Install cwd no longer exists".to_string(),
                detail: format!(
                    "The sidecar's `installCwd` (`{rel}`) resolved to `{}` but: {e}",
                    abs.display()
                ),
                suggestion: Some(
                    "Change `install.installCwd` in `statecraft.yaml` to a folder \
                     that exists, then run `statecraft design-system rebuild \
                     <workspace>/<slug>`."
                        .to_string(),
                ),
                log_path: None,
            })
        }
        None => Ok(repo_root.to_path_buf()),
    }
}

/// Where the scratch build directory lives for one slug.
///
/// The scratch nests under `install_cwd` when that differs from the repo root.
/// The three modules we synthesise from inline manifest source —
/// `import-frame.vue` (`frameSource`), `import-frame-install.ts`
/// (`frameInstallSource`) and `statecraft.plugins.mjs` (`pluginsSource`) —
/// resolve their bare imports by walking up from wherever they are written. At
/// the repo root that walk finds `<repo>/node_modules` and never
/// `<install_cwd>/node_modules`, so an app in `client/` or `frontend/` (four of
/// ten repos in the 2026-09-01 Vue batch) could not
/// `import { createVuetify } from 'vuetify'` at all. `frameInstallSource` is
/// hit hardest, since it imports the plugins it installs. Nesting makes the
/// walk hit the app's own tree on its first hop and still reach the repo root
/// afterwards, so resolution only gains paths.
///
/// Everything the scratch emits is anchored through `pathdiff_from(scratch, …)`
/// and `resolve(__dirname, …)`, so a deeper scratch changes no import
/// specifier, only the number of `..` components in already-computed paths.
///
/// Two rules keep this from being a migration:
///
/// 1. `install_cwd == repo_root` keeps the old path, so every repo that builds
///    today keeps its warm scratch, its `node_modules` and its toolchain
///    marker. Only the repos broken today move.
/// 2. An `install_cwd` that escapes the repo root falls back to the repo root.
///    Vite's `root` is the repo root, which `@vanilla-extract/compiler` depends
///    on (issue #43): sources outside `root` come back as `/@fs/<abs>` URLs and
///    produce malformed module IDs. `installCwd: ..` is a legitimate shape that
///    works today, so it degrades rather than erroring.
///
/// This function does no I/O and deliberately does not canonicalise. It takes
/// the manifest's raw `installCwd` string rather than the canonical
/// `install_cwd` path, and resolves it lexically against `repo_root`, which
/// keeps the containment test correct. `install_cwd` elsewhere in the build is
/// canonicalised, and on macOS a temp dir canonicalises `/var/...` to
/// `/private/var/...`, so comparing it against an un-canonicalised `repo_root`
/// answers "not contained" for a properly nested directory. Building the path
/// from the canonical form instead would put the scratch outside Vite's `root`
/// and reintroduce the `/@fs/` bug. Both halves stay lexical, in the same
/// namespace as the `repo_root` the caller holds.
pub fn scratch_dir_for(
    repo_root: &Path,
    install_cwd_rel: Option<&str>,
    slug: &str,
    base: &str,
) -> PathBuf {
    let anchor = install_folder(repo_root, install_cwd_rel);
    let folder = if slug.trim().is_empty() { "_build" } else { slug };
    anchor.join(base).join(folder)
}

/// Files a live build makes that are read after it: the bundle and the
/// records the build driver writes. They and every `.log` file are moved out
/// of the repo by [`move_live_build_out_of_repo`].
const KEPT_BUILD_FILES: &[&str] = &["dist", "package-exports.json", "node-imports.json"];

/// The dev server's folder inside a live build's scratch. It stays while the
/// server runs. It must be inside the install folder: the modules the server
/// generates, such as the entry, the prelude and the frame wrapper, import the
/// repo's packages, and the bundler finds those in the `node_modules` folders
/// above the importing file. [`create_build_folder`] gives it a `.gitignore`.
pub const DEV_SERVER_FOLDER: &str = "serve";

/// Where the results of the live build that uses `scratch` are kept, outside
/// the repo: `~/.statecraft/live-builds/<slug>-<hash>/`. The hash is of the
/// scratch path, with the repo folder's symlinks resolved, so two repos with
/// the same slug do not share a folder.
pub fn kept_live_build_dir(scratch: &Path) -> PathBuf {
    let base = crate::auth::state_dir().unwrap_or_else(|_| std::env::temp_dir().join(".statecraft"));
    kept_dir_under(&base, scratch)
}

fn kept_dir_under(base: &Path, scratch: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};
    let slug = scratch.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // The scratch and its base folder may not exist. The folder above them
    // is the repo, or the install folder in it, which does.
    let resolved = match scratch.parent().and_then(Path::parent) {
        Some(anchor) => anchor
            .canonicalize()
            .map(|a| a.join(scratch.strip_prefix(anchor).unwrap_or(scratch)))
            .unwrap_or_else(|_| scratch.to_path_buf()),
        None => scratch.to_path_buf(),
    };
    let hash = format!("{:x}", Sha256::digest(resolved.to_string_lossy().as_bytes()));
    base.join("live-builds").join(format!("{slug}-{}", &hash[..12]))
}

/// Where a webpack or Rspack build that uses `scratch` keeps its cache: in the
/// build's kept folder outside the repo, so it survives the removal of the
/// scratch after each build. `None` for a scratch that is not a live build's,
/// such as a dev server's, which keeps its cache in its own folder.
pub fn bundler_cache_dir(scratch: &Path) -> Option<PathBuf> {
    let base = scratch.parent()?.file_name()?.to_str()?;
    (base == LIVE_SCRATCH_DIR).then(|| kept_live_build_dir(scratch).join("bundler-cache"))
}

/// Hold the build folder `scratch` for one build. The sync program and a
/// coding agent's design system check use the same folder, and each removes
/// the working files when it finishes, so the second build waits for the
/// first. The lock is a file in the user's temporary folder, outside the
/// repo, named like the build's kept folder, so it works across processes.
/// `None` when the lock cannot be taken, and then the build goes ahead
/// without it.
pub async fn lock_live_build(scratch: &Path) -> Option<nix::fcntl::Flock<fs::File>> {
    let name = kept_live_build_dir(scratch).file_name()?.to_string_lossy().into_owned();
    let path = std::env::temp_dir().join("statecraft-build-locks").join(format!("{name}.lock"));
    tokio::task::spawn_blocking(move || lock_file(&path, true)).await.ok().flatten()
}

fn lock_file(path: &Path, wait: bool) -> Option<nix::fcntl::Flock<fs::File>> {
    use nix::fcntl::{Flock, FlockArg};
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).ok()?;
    }
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(path).ok()?;
    let arg = if wait { FlockArg::LockExclusive } else { FlockArg::LockExclusiveNonblock };
    match Flock::lock(file, arg) {
        Ok(lock) => Some(lock),
        Err((_, e)) => {
            if wait {
                tracing::warn!("[bundler] could not lock {}: {e}", path.display());
            }
            None
        }
    }
}

/// Move a live build's results out of the repo, then remove its working files
/// from the repo. Returns the folder that now holds the results.
///
/// A live build must leave the repo unchanged, but its generated modules have
/// to sit inside the install folder to find its packages. So the build runs
/// there, and afterwards only the dev server's folder stays, for as long as
/// the server runs. Each step is best effort: a file that cannot be moved is
/// logged and the rest still goes.
pub fn move_live_build_out_of_repo(scratch: &Path) -> PathBuf {
    let kept = kept_live_build_dir(scratch);
    move_build_files(scratch, &kept);
    kept
}

pub(super) fn move_build_files(scratch: &Path, kept: &Path) {
    // A build that stopped before it made its folder has nothing to keep.
    if !scratch.is_dir() {
        remove_empty_scratch(scratch);
        return;
    }
    if let Err(e) = fs::create_dir_all(kept) {
        tracing::warn!("[bundler] could not create {}: {e}", kept.display());
        return;
    }
    let logs: Vec<String> = fs::read_dir(scratch)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.ends_with(".log"))
                .collect()
        })
        .unwrap_or_default();
    for name in KEPT_BUILD_FILES.iter().copied().chain(logs.iter().map(String::as_str)) {
        let from = scratch.join(name);
        let to = kept.join(name);
        // An old copy goes, so a build that wrote no record leaves none.
        remove_path(&to);
        if from.symlink_metadata().is_err() {
            continue;
        }
        if fs::rename(&from, &to).is_err() {
            // A repo on another disk cannot be renamed into the home folder.
            if let Err(e) = copy_path(&from, &to) {
                tracing::warn!("[bundler] could not keep {}: {e}", from.display());
            }
        }
    }
    if let Ok(entries) = fs::read_dir(scratch) {
        for entry in entries.flatten() {
            if entry.file_name() != DEV_SERVER_FOLDER {
                remove_path(&entry.path());
            }
        }
    }
    remove_empty_scratch(scratch);
}

/// Remove `scratch` if it is empty, then its base folder
/// (`.statecraft-live-build`) if that holds nothing but its `.gitignore`.
pub fn remove_empty_scratch(scratch: &Path) {
    let _ = fs::remove_dir(scratch);
    let Some(base) = scratch.parent() else { return };
    if base.file_name().and_then(|n| n.to_str()) != Some(LIVE_SCRATCH_DIR) {
        return;
    }
    let only_gitignore = fs::read_dir(base)
        .map(|entries| entries.flatten().all(|e| e.file_name() == ".gitignore"))
        .unwrap_or(false);
    if only_gitignore {
        let _ = fs::remove_file(base.join(".gitignore"));
        let _ = fs::remove_dir(base);
    }
}

fn remove_path(path: &Path) {
    let result = match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(_) => return,
    };
    if let Err(e) = result {
        tracing::warn!("[bundler] could not remove {}: {e}", path.display());
    }
}

fn copy_path(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_path(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        fs::copy(from, to).map(|_| ())
    }
}

/// The folder packages are installed in: `install.installCwd` when it is a
/// folder inside the repo, otherwise the repo itself. A build's generated
/// files must sit inside it to find those packages.
pub fn install_folder(repo_root: &Path, install_cwd_rel: Option<&str>) -> PathBuf {
    match install_cwd_rel {
        Some(rel) => {
            let joined = normalise_join(repo_root, rel);
            if joined != repo_root && joined.starts_with(repo_root) {
                joined
            } else {
                repo_root.to_path_buf()
            }
        }
        None => repo_root.to_path_buf(),
    }
}

/// Lexically normalise a repo-relative join, collapsing `.` and `..` without
/// touching the filesystem.
fn normalise_join(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for part in rel.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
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

async fn build_legacy_bundle(
    spec: LiveBundleSpec<'_>,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<BundleArtifacts, ImportError> {
    // Resolve the install cwd: sidecar's `installCwd` joined onto repo
    // root if set (may walk up via `../`), else repo root itself. Path
    // existence was validated at init time; if it's gone now, surface a
    // clean error rather than letting Command::current_dir error out.
    let install_cwd: PathBuf =
        resolve_install_cwd(spec.repo_root, spec.install.install_cwd.as_deref())?;
    crate::node_manager::register_manifest_env(&install_cwd, &spec.install.env);
    crate::node_manager::register_manifest_node(&install_cwd, spec.install.node.as_ref());

    // Node first, so a missing Node is the first thing reported. The package
    // manager is resolved by `install_phase`, and only when it installs.
    probe_node_version()?;
    stop_if_folder_needs_setup(&spec, &install_cwd).await?;

    ensure_local_scratch_dir(&spec.scratch).map_err(|e| {
        ImportError::plain(
            "Couldn't create local-build scratch directory",
            format!(
                "Failed to create `{}`: {e}",
                spec.scratch.display()
            ),
        )
    })?;

    // If this slug's scratch used to sit at the repo root and now nests under
    // `install.installCwd`, the old one is orphaned. Nothing in the daemon has
    // ever deleted a scratch, so it would sit there with its `node_modules`
    // forever — hundreds of MB on a developer machine.
    remove_orphaned_root_scratch(spec.repo_root, &spec.scratch);

    // Tailwind setup comes from the sidecar: `import` / `live update` wrote
    // the mode, globals and config explicitly. There is no path scanning here.
    // The old `probe_local_tailwind` hardcoded-paths heuristic silently
    // mis-classified monorepo layouts (Plane: globals at
    // `packages/ui/styles/globals.css`) and produced bundles with theme tokens
    // but zero utility classes. If the user picked v3/v4 but supplied no
    // globals, hard-fail with a remediation hint so a missing globals path is
    // never a silent miss.
    let tailwind_mode = spec.tailwind_mode;
    let globals_css: Vec<PathBuf> = spec
        .tailwind_globals_css
        .iter()
        .map(|p| spec.repo_root.join(p))
        .collect();
    let tailwind_config: Option<PathBuf> = spec
        .tailwind_config
        .as_ref()
        .map(|p| spec.repo_root.join(p));

    if matches!(tailwind_mode, TailwindMode::V3 | TailwindMode::V4)
        && globals_css.is_empty()
    {
        let mode_label = match tailwind_mode {
            TailwindMode::V3 => "v3",
            TailwindMode::V4 => "v4",
            TailwindMode::None => unreachable!(),
        };
        return Err(ImportError {
            command: None,
            title: "Tailwind mode set but no globals CSS path configured".to_string(),
            detail: format!(
                "The manifest's `tailwind.build.mode` is `{mode_label}` but `globalsCss` is \
                 empty. Without a globals CSS path the scratch build can't generate utility \
                 classes — the bundle would only contain theme tokens (the silent failure mode \
                 this field was added to prevent)."
            ),
            suggestion: Some(
                "Add a `globalsCss:` entry under `tailwind.build:` in your `statecraft.yaml` \
                 pointing at your Tailwind globals (typically `src/index.css`, \
                 `app/globals.css`, or a monorepo subpath like \
                 `packages/ui/styles/globals.css`), then save. Or drop the `tailwind.build:` \
                 block if you didn't mean to enable Tailwind."
                    .to_string(),
            ),
            log_path: None,
        });
    }
    if matches!(tailwind_mode, TailwindMode::V3) && tailwind_config.is_none() {
        return Err(ImportError {
            command: None,
            title: "Tailwind v3 set but no tailwind.config.* path configured".to_string(),
            detail:
                "The manifest's `tailwind.build.mode` is `v3` but `config` is empty. \
                 The previous behaviour silently fell back to `<repo_root>/tailwind.config.js`, \
                 which produced a working build in conventional layouts but masked the real \
                 path when the config lived elsewhere (monorepo subpackages, custom layouts) — \
                 the silent failure mode this field was added to prevent."
                    .to_string(),
            suggestion: Some(
                "Add a `config:` entry under `tailwind.build:` in your `statecraft.yaml` \
                 pointing at your Tailwind v3 config (e.g. `tailwind.config.ts`), then save. \
                 Or set `mode: v4` (no config file needed), or drop the block, if you \
                 didn't mean v3."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // CSS-in-JS engine preflight — framework-scope match and
    // required-config presence. Mirrors the tailwind-config gate above:
    // surface the missing requirement as a clean ImportError pointing
    // at the relevant CLI flag rather than letting the engine's own
    // runtime throw deep inside `vite build` / `panda codegen` /
    // canvas init.
    let panda_config_abs: Option<PathBuf> = match spec.css_engine {
        Some(engine_spec) => {
            if !engine_spec.framework.permits(spec.framework) {
                return Err(ImportError {
                    command: None,
                    title: format!(
                        "CSS engine `{}` doesn't support {} projects",
                        engine_spec.display,
                        spec.framework.as_str(),
                    ),
                    detail: format!(
                        "The sidecar's `cssEngine` is `{}` but the design system's \
                         framework is `{}`. `{}` only supports {}.",
                        engine_spec.id,
                        spec.framework.as_str(),
                        engine_spec.display,
                        engine_spec.framework.as_label(),
                    ),
                    suggestion: Some(
                        "Remove (or change) the `cssEngine:` field in your `statecraft.yaml` \
                         and save (pick a framework-compatible engine — vanilla-extract, \
                         linaria, macaron, and panda work for both React and Vue)."
                            .to_string(),
                    ),
                    log_path: None,
                });
            }
            if matches!(engine_spec.requires_config_field, Some("pandaConfig")) {
                let path = spec
                    .panda_config
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| ImportError {
                        command: None,
                        title: "Panda CSS engine selected but no panda.config.* path configured"
                            .to_string(),
                        detail:
                            "The manifest's `cssEngine` is `panda` but `pandaConfig` is empty. \
                             `panda codegen` needs an explicit config path; the daemon \
                             doesn't scan for one (same `ask, don't detect` rule that drove \
                             the Tailwind v3 config rewrite — heuristics rabbit-holed users \
                             in monorepo subpackages)."
                                .to_string(),
                        suggestion: Some(
                            "Add `pandaConfig: path/to/panda.config.ts` to your \
                             `statecraft.yaml` and save. Or remove the `cssEngine:` field \
                             if you didn't mean Panda."
                                .to_string(),
                        ),
                        log_path: None,
                    })?;
                let abs = spec.repo_root.join(path);
                let canonical = abs.canonicalize().map_err(|e| ImportError {
                    command: None,
                    title: "Panda config path doesn't resolve".to_string(),
                    detail: format!(
                        "The manifest's `pandaConfig` (`{path}`) resolved to `{}` but: {e}",
                        abs.display()
                    ),
                    suggestion: Some(
                        "Fix `pandaConfig:` in your `statecraft.yaml` to point at an \
                         existing file (repo-relative path) and save."
                            .to_string(),
                    ),
                    log_path: None,
                })?;
                Some(canonical)
            } else {
                None
            }
        }
        None => None,
    };

    write_local_scratch_files(
        &spec.scratch,
        spec.repo_root,
        &spec.entry_abs,
        spec.entry_source.as_deref(),
        spec.frame_abs.as_deref(),
        spec.frame_source.as_deref(),
        spec.frame_language.as_deref(),
        spec.frame_install_abs.as_deref(),
        spec.frame_install_source.as_deref(),
        &globals_css,
        tailwind_config.as_deref(),
        tailwind_mode,
        &spec.tailwind_content,
        spec.user_peers,
        spec.framework,
        spec.vue_version.as_deref().unwrap_or(DEFAULT_VUE_VERSION),
        &spec.scss_shared,
        &spec.scss_load_paths,
        &spec.aliases,
        &spec.resolve_conditions,
        spec.defines,
        spec.css_engine,
        &spec.css_engine_imports,
        spec.css_engine_imports_replace_defaults,
        spec.unocss_build.as_ref(),
        &spec.unocss_extra_safelist,
        spec.plugins_abs.as_deref(),
        spec.plugins_source.as_deref(),
        &spec.extra_packages,
    )?;

    // Snapshot the files we just wrote: package.json, index.css,
    // vite.config.mjs, and postcss.config.js on v3. Just before
    // `run_vite_build` we re-read them and compare; on mismatch we warn and
    // rewrite from this snapshot, so vite always sees the configured state
    // whatever touched the scratch in between. A 2026-05 Plane investigation
    // found a non-reproducible case where the scratch regressed to the
    // no-Tailwind shape between `write_local_scratch_files` and the bundle
    // read; the writer was never identified, so this is defence in depth.
    // Reading from disk rather than recomputing from the synthesise_* helpers
    // avoids threading all the inputs through twice and cannot diverge from
    // what was written.
    let scratch_snapshot = capture_scratch_snapshot(&spec.scratch, tailwind_mode).map_err(|e| {
        ImportError::plain(
            "Couldn't snapshot scratch files for defensive re-verify",
            e.to_string(),
        )
    })?;

    // Install path. Three modes, in priority order:
    //   1. `skip_install` set → don't install, trust the user's existing
    //      node_modules. (Common when the engineer runs install via their
    //      monorepo's `pnpm dev` script and just wants Statecraft to
    //      bundle the result.)
    //   2. `install_command` set → shell out to it verbatim from the
    //      install cwd. Suppresses the declared PM completely.
    //   3. Default → run the declared package manager's install at
    //      `install_cwd`. See `declared_package_manager`.
    // When `--workspace-build-cmd` is set, the user is opting into a
    // monorepo flow whose subpackage state we can't trust by inspecting
    // workspace-root `node_modules` alone (round-3 supabase/langfuse/
    // plane/dify all hit "tsc/next/react-router not found" mid-workspace-
    // build because subpackage node_modules were stale or never populated).
    // Force a fresh install in that path. Skipped when the user explicitly
    // set `--skip-install` (they're managing node_modules themselves) or
    // when they passed a verbatim `--install-command` (which is its own
    // owner of install behaviour).
    let mut install_warnings =
        install_phase(&spec, &install_cwd, run_install_scripts, registry).await?;

    // CSS-engine host peer check. Some engines (Macaron today) resolve packages
    // relative to the demo root at build time rather than the scratch, so the
    // engine's `host_peer_deps` must exist in `<install_cwd>/node_modules/`. A
    // peer missing here means the user's install failed silently or their
    // `package.json` doesn't declare it. Report that now with a clean error
    // rather than letting vite fail later with a misleading engine-config
    // message.
    verify_host_peer_deps(&install_cwd, spec.css_engine)?;

    // Workspace build step (post-install, pre-vite). Runs the user's
    // monorepo build command verbatim from `install_cwd` so workspace
    // siblings have their `dist/` populated before the bundler tries
    // to resolve them. Composes with all three install modes above
    // (skip_install / install_command / default).
    workspace_build_phase(&spec, &install_cwd, registry).await?;

    // In the user's own folder, Statecraft's build tools are installed in its
    // own data folder, and the scratch only links to them.
    let toolchain_root = if spec.install.leave_repo_unchanged { Some(shared_toolchain_root()?) } else { None };
    let toolchain_home = match &toolchain_root {
        Some(root) => ToolchainHome::Shared(root),
        None => ToolchainHome::InScratch,
    };
    ensure_scratch_toolchain(&spec.scratch, &spec.extra_packages, registry, toolchain_home).await?;

    // Defensive re-verify of the scratch state we wrote earlier. If
    // anything touched these files between `write_local_scratch_files`
    // and now (install scripts, postinstall, parallel build, or
    // whatever the Plane Heisenbug actually was), rewrite from the
    // post-initial-write snapshot before vite picks up a corrupted
    // config. The warn line is the diagnostic that lights up if this
    // ever fires in production.
    verify_scratch_snapshot_or_rewrite(&scratch_snapshot);

    // CSS-in-JS codegen prereq (Panda). Runs from `install_cwd` so the
    // generated `styled-system/` lands where the user's source imports
    // resolve. Routed through the same package-manager-aware sh wrapper
    // the workspace-build command uses so `pnpm exec panda` / `npx
    // panda` resolve via PATH + node_modules/.bin. Other engines have
    // `codegen == None` and skip this branch entirely.
    if let (Some(engine_spec), Some(panda_config_path)) =
        (spec.css_engine, panda_config_abs.as_ref())
    {
        if let Some(codegen) = engine_spec.codegen {
            let cmd_str = if codegen.pass_config_flag {
                format!(
                    "{} {} --config {:?}",
                    codegen.binary,
                    codegen.subcommand,
                    panda_config_path.to_string_lossy(),
                )
            } else {
                format!("{} {}", codegen.binary, codegen.subcommand)
            };
            if spec.install.leave_repo_unchanged {
                // Codegen writes into the folder, so it is not run. The
                // folder's own install usually runs it.
                install_warnings.push(BuildWarning::new(
                    "codegen_not_run",
                    format!(
                        "Statecraft did not run `{cmd_str}` in {}, so that the folder stays unchanged. \
                         If the build cannot find the generated files, run `{cmd_str}` there, then try again.",
                        install_cwd.display()
                    ),
                ));
            } else {
                tracing::info!(
                    "[bundler] running CSS-engine codegen in {} ({})",
                    install_cwd.display(),
                    cmd_str,
                );
                run_workspace_build_command(&install_cwd, &spec.scratch, &cmd_str, manifest_pm_pin(&spec.install), registry).await?;
            }
        }
    }

    let build_warnings = run_vite_build(
        spec.repo_root,
        &install_cwd,
        &spec.scratch,
        &spec.aliases,
        &spec.extra_packages.keys().cloned().collect(),
        spec.sourcemap,
        registry,
    )
        .await?;

    let js_path = spec.scratch.join("dist/bundle.js");
    let css_path = spec.scratch.join("dist/bundle.css");
    let build_log = spec.scratch.join("build.log");

    let js_bytes = fs::read(&js_path).map_err(|e| ImportError {
        command: None,
        title: "Bundle output missing".to_string(),
        detail: format!(
            "Expected {} but Vite produced nothing: {e}",
            js_path.display()
        ),
        suggestion: Some(
            "Check the build log for the real error; the Vite exit was clean but the JS bundle wasn't emitted."
                .to_string(),
        ),
        log_path: Some(build_log.clone()),
    })?;

    let css_bytes = match fs::read(&css_path) {
        Ok(b) if !b.is_empty() => Some(b),
        _ => None,
    };

    // When Tailwind mode is active, a build that contributes no real CSS means
    // the framework never ran over the sources, and shipping it gives a
    // tokens-only, unstyled bundle. Two shapes are caught:
    //
    //   1. Empty CSS output. We inject the entry directives (`@tailwind
    //      base` for v3, `@import "tailwindcss"` for v4), so even a
    //      zero-match content scan still emits the preflight reset. A
    //      truly empty result means Tailwind didn't run at all.
    //
    //   2. Non-empty CSS that still carries the literal, unexpanded
    //      entry directive. A processed build never leaves those in the
    //      output; their presence means PostCSS (v3) / the Vite plugin
    //      (v4) never processed the entry, so all that survived is the
    //      plain CSS the globals inlined. The dub import hit exactly this:
    //      Vite resolved its postcss config from `root` (the repo root)
    //      and never found the scratch's `postcss.config.js`, so only
    //      `themes.css`'s ~1.3 KB of token variables shipped, padding the byte
    //      count just above zero and slipping past shape (1). Byte count is
    //      the wrong signal; the surviving directive identifies it instead.
    //
    // This is the "validates and builds but renders unstyled" class that
    // DS-import is meant to catch in-loop.
    if matches!(tailwind_mode, TailwindMode::V3 | TailwindMode::V4) {
        let mode_label = match tailwind_mode {
            TailwindMode::V3 => "v3",
            TailwindMode::V4 => "v4",
            TailwindMode::None => unreachable!(),
        };
        let has_preflight = css_bytes
            .as_deref()
            .map(css_has_tailwind_preflight)
            .unwrap_or(false);
        // A leftover directive only signals failure when Tailwind also
        // emitted no preflight — otherwise it's just a harmless duplicate
        // from the inlined globals on an otherwise-good build.
        let directive_survived = !has_preflight
            && css_bytes
                .as_deref()
                .map(|b| css_has_unprocessed_tailwind_directive(b, tailwind_mode))
                .unwrap_or(false);
        if css_bytes.is_none() || directive_survived {
            let why = if directive_survived {
                "the build emitted CSS that still contains the unexpanded Tailwind entry \
                 directive — Tailwind never processed the entry, so only the inlined plain \
                 CSS (e.g. token variables from `globalsCss`) survived and every utility \
                 class is missing"
            } else {
                "the build emitted 0 bytes of CSS. The entry directives are injected \
                 automatically, so even a zero-match content scan would still emit Tailwind's \
                 preflight reset — an empty result means Tailwind never ran"
            };
            return Err(ImportError {
                command: None,
                title: "Tailwind build produced no utility CSS".to_string(),
                detail: format!(
                    "`tailwind.build.mode` is `{mode_label}` but {why}. Usual causes: Vite \
                     didn't pick up the scratch `postcss.config.js` (it searches from the repo \
                     `root`, so a monorepo whose postcss config isn't at the repo root, or has \
                     none there, misses it); the tailwind config failed to load (the generated \
                     wrapper `_statecraft_tailwind.config.ts` imports the user config, which \
                     imports an unbuilt workspace package — check build.log for a jiti/resolve \
                     error); or the content globs resolved to a tree with no source files."
                ),
                suggestion: Some(
                    "For v3: confirm `tailwind.build.content` points at the package's real source \
                     (e.g. `packages/ui/src/**/*.{ts,tsx}`, resolved relative to the statecraft.yaml \
                     dir) and that the user's tailwind config loads without a workspace-package \
                     error. For v4: confirm the `@source` globs / globalsCss reach the components."
                        .to_string(),
                ),
                log_path: Some(build_log.clone()),
            });
        }
    }

    // #179 C1: unconditional guard against shipping raw Tailwind directives.
    // The block above tolerates a duplicate entry directive on an otherwise-good
    // configured build; this catches the cases it can't: a repo with no
    // `tailwind:` block at all (so the block above never runs) that ships
    // `@theme`/`@utility`/`@apply`/`@tailwind` verbatim. CSS bytes are non-zero,
    // so the "0 KB" check never fires, yet every utility class is missing.
    if let Some(css) = css_bytes.as_deref() {
        let survived = scan_unprocessed_tailwind_directives(css);
        let relevant: Vec<&str> = if matches!(tailwind_mode, TailwindMode::None) {
            survived
        } else {
            // In-mode the entry directive is tolerated above; only the
            // input-only secondary at-rules (never present in valid expanded
            // output) signal a real failure here.
            survived
                .into_iter()
                .filter(|d| *d != "@tailwind" && *d != "@import \"tailwindcss\"")
                .collect()
        };
        if !relevant.is_empty() {
            let list = relevant.join(", ");
            let (why, fix) = if matches!(tailwind_mode, TailwindMode::None) {
                (
                    "No `tailwind:` block is configured, so the build never ran Tailwind \
                     — the directives passed straight through.",
                    "Add a `tailwind.build:` block to `statecraft.yaml` with `mode: v3` or \
                     `mode: v4` and `globalsCss:` (v4 auto-detects content; v3 also needs \
                     `config:`), then run `statecraft design-system rebuild <workspace>/<slug>` \
                     so the build compiles your utilities.",
                )
            } else {
                (
                    "Tailwind ran but left these directives unexpanded — usually a CSS file \
                     outside the configured content / `@source` globs, or an `@apply` against a \
                     utility that wasn't generated.",
                    "Confirm the file carrying these directives is reached by your Tailwind \
                     content globs (`tailwind.build.config` in `statecraft.yaml` for v3) or `@source` globs (v4).",
                )
            };
            return Err(ImportError {
                command: None,
                title: "CSS shipped unprocessed Tailwind directives".to_string(),
                detail: format!(
                    "The built CSS still contains raw Tailwind directives ({list}) that the \
                     browser ignores, so the components render unstyled. {why}"
                ),
                suggestion: Some(fix.to_string()),
                log_path: Some(build_log.clone()),
            });
        }
    }

    // #179 C2, rewritten for #275: does the bundle we just built actually
    // evaluate?
    //
    // `BUILD_TIME_SENTINEL_GLOBALS` stood here before: a lexical scan for
    // eight hardcoded names over the entry file's bytes. Its own comment said
    // a hardcoded list was the wrong shape and that the complete answer
    // needed a parser we already had, one that ran only under the DS-import
    // agent. `__VUETIFY_VERSION__` was not one of the eight, so Vuetify built
    // green, published, reported OK, and every frame on the canvas was blank.
    //
    // That parser now runs here, from the same TypeScript the agent calls
    // (`services/journey-worker/src/dsImport/freeIdentifiers.ts`, embedded via
    // `npm run build:bundle-load-check`), so the two paths give the same
    // answer. Running a parser rather than a byte scan buys two things: it
    // survives minified single-line files and `/*#__PURE__*/` annotations
    // (494 in one real bundle), and it walks the chunk graph, so a code-split
    // design system is covered. The scan it replaces only ever saw `js_bytes`.
    //
    // `dist/` is fully on disk here. `collect_bundle_assets` below has not run
    // yet, but the Vite build wrote the tree before it returned.
    let define_keys: Vec<String> = spec.defines.iter().map(|(k, _)| k.clone()).collect();
    let load_check_entry = spec.scratch.join("dist/bundle.js");
    let load_check_warnings = match crate::bundle_load_check::check_bundle(
        &load_check_entry,
        &define_keys,
        spec.user_peers,
        spec.framework,
        spec.vue_version.as_deref(),
    )
    .await
    {
        crate::bundle_load_check::Outcome::Ok(report) => {
            // One line per build, at INFO. In #273 both scheduling paths for
            // the build loop logged at `debug!` and the daemon log carries no
            // DEBUG, which is why 9,738 builds in 8.5 hours appeared to have no
            // cause. A check that refuses builds has to record what it saw
            // every time, or an intermittent verdict cannot be diagnosed from a
            // user's log.
            tracing::info!(
                "[bundle-load-check] {} chunks={} defines={} fatal={} warn={} other={} missing={}{}",
                load_check_entry.display(),
                report.chunks_scanned,
                define_keys.len(),
                report.fatal_identifiers.len()
                    + report.fatal_missing_exports.len()
                    + report.fatal_node_imports.len()
                    + report.fatal_unprovided_imports.len(),
                report.warn_identifiers.len()
                    + report.warn_missing_exports.len()
                    + report.warn_node_imports.len()
                    + report.warn_unprovided_imports.len(),
                report.other_free.len(),
                report.missing_chunks,
                report
                    .skipped
                    .as_deref()
                    .map(|s| format!(" skipped={s}"))
                    .unwrap_or_default(),
            );
            crate::bundle_load_check::classify(&report, &build_log).map_err(|e| *e)?
        }
        // A check that cannot run must never fail a build that otherwise
        // succeeded, but it must not be silent either: an unreported no-op is
        // what #275 cost.
        crate::bundle_load_check::Outcome::InfraError { reason } => {
            vec![crate::bundle_load_check::scan_unavailable_warning(&reason)]
        }
    };

    // #256: three measurements on the artifact we just produced, none of which
    // can fail a build.
    //
    // The four checks above this point all hard-fail and were written against a
    // build that broke. These cover a different case: the build worked exactly
    // as configured and the configuration was wrong. They warn and the bundle
    // ships.
    //
    // All three read only the bytes in hand. Nothing here knows what a utility
    // class means, which library emitted it, or what a token should resolve to.
    // There is deliberately no table of "real" class names or "expected"
    // tokens, because one would be wrong for the first design system that
    // customises its theme (`ARCHITECTURE.md`).
    let mut warnings = scan_css_warnings(
        &js_bytes,
        css_bytes.as_deref(),
        spec.runtime_style_cache || spec.css_engine.map(|e| e.runtime).unwrap_or(false),
    );

    // #259, same rule as the three above: report when the build ignored
    // something. We now set `build.copyPublicDir: false`, which is correct (those files
    // were never addressable from a frame), but a repo that keeps its images
    // in `public/` deserves to be told they are not in the bundle rather than
    // to find out from a broken `<img>`.
    if let Some(w) = scan_skipped_public_dir(spec.repo_root) {
        warnings.push(w);
    }

    // #262. The bundle cannot load, and until now only the browser console
    // reported it. `esmExternals: true` stops the bundler making one of
    // these; this catches the repo's own source writing one by hand.
    //
    // Reads `js_bytes` only. Measured: 0 of the 62 bundles on disk emit an
    // `assets/` tree, because that needs a lazy `import()` or a Web Worker and
    // none of them has one. If that changes, union the specifier sets over
    // `assets` after `collect_bundle_assets` rather than guessing now.
    if let Some(w) = scan_external_default_imports(&js_bytes, spec.user_peers) {
        warnings.push(w);
    }

    // #275. The parser-based check above already covers this case (`default` is
    // a name the pinned module either exports or does not) and covers it across
    // every chunk, where the byte scan sees only the entry's first 64 kB. The
    // byte scan stays: it is cheap, independently calibrated, and keyed off
    // `EXTERNALS_WITHOUT_DEFAULT_EXPORT`, which `check-peer-parity.ts` verifies
    // against the live pins in both directions. Two checks for one failure is
    // not the drift #275 was about, which was two different answers on two
    // different paths. Folding them into one is a follow-up.
    warnings.extend(load_check_warnings);

    // #261. Rollup reports that it dropped a name and nothing else listens.
    // Collected inside `run_vite_build`, which is where the log is.
    warnings.extend(build_warnings);

    // #278 follow-up. An `install.registry` entry the chosen package manager
    // was never given. Collected at the install branch above, where the
    // manager is known.
    warnings.extend(install_warnings);

    // Collect the full dist/ tree. For a single-file build this is just
    // bundle.js (+ bundle.css); for a code-split build (lazy import / Web
    // Worker) it also includes the worker chunk and every assets/ chunk.
    // The entry + css are re-read here so `assets` is the complete set the
    // multi-asset upload path iterates; `js_bytes`/`css_bytes` above stay the
    // authoritative copies for the single-file path and the scans.
    let dist_dir = spec.scratch.join("dist");
    let mut assets: Vec<BundleAsset> = Vec::new();
    collect_bundle_assets(&dist_dir, &dist_dir, &mut assets).map_err(|e| ImportError {
        command: None,
        title: "Could not read build output".to_string(),
        detail: format!("Failed to enumerate {}: {e}", dist_dir.display()),
        suggestion: Some(
            "The Vite build exited cleanly but its dist/ tree could not be read.".to_string(),
        ),
        log_path: Some(build_log.clone()),
    })?;

    Ok(BundleArtifacts {
        js_bytes,
        css_bytes,
        assets,
        entry_path: "bundle.js".to_string(),
        scratch_dir: spec.scratch,
        build_log,
        warnings,
        // Statecraft's own bundler does not run the repo's plugins.
        repo_writes: Vec::new(),
    })
}

/// Delete the repo-root scratch this slug used to build in, once its scratch
/// has moved under `install.installCwd`.
///
/// Best-effort and deliberately timid. It only fires when the active scratch is
/// genuinely nested, it reconstructs the legacy path from the active one rather
/// than being told it, and it refuses to delete anything that doesn't carry
/// `.toolchain-pkg-json.cache` — the marker only our own installer writes. A
/// user directory that happens to collide with the name is left alone, and a
/// failure is swallowed: a leftover scratch is untidy, a green build turned red
/// by a cleanup is not.
/// In a build that must leave the folder unchanged, stop with the "Folder
/// needs setting up" error before the build folder is created, so a folder
/// with no `node_modules` stays as it was. A Node version problem is reported
/// first, as [`install_phase`] does. Shared like [`install_phase`].
pub(super) async fn stop_if_folder_needs_setup(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
) -> Result<(), ImportError> {
    if !spec.install.leave_repo_unchanged || spec.install.skip_install || has_node_modules(install_cwd) {
        return Ok(());
    }
    let repo_bundler = spec.native.as_ref().is_some_and(|o| o.bundler.is_repo_bundler());
    preflight_node_pin(install_cwd, repo_bundler).await?;
    Err(folder_setup_error_checked(install_cwd, &spec.install).await)
}

/// Install the repo's dependencies for a build. Shared by the built-in bundler
/// and by the build that uses the repo's own bundler
/// (`super::native_build`). Returns warnings to fold into the build's warnings.
pub(super) async fn install_phase(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<Vec<BuildWarning>, ImportError> {
    // A fresh checkout with a workspace build installs again, so the build's
    // devDependencies are there. Never in a build that leaves the folder
    // unchanged, which covers every live build of the user's own folder.
    let force_install_for_workspace_build = spec.install.workspace_build_command.is_some()
        && !spec.install.leave_repo_unchanged
        && !spec.install.skip_install
        && spec.install.install_command.is_none();
    // Issue #278 follow-up. Collected at the install branch, where the package
    // manager is known, and folded into the build's warnings below. Declared
    // ahead of `preflight_node_pin` because that runs before every install
    // branch and has a contradiction of its own to report (#300).
    let mut install_warnings: Vec<BuildWarning> = Vec::new();
    // Node pin gate before any install branch (including skip-install
    // and cached-node_modules, whose later vite/workspace-build spawns
    // still wrap with the chosen Node): use the running Node or the
    // installed `node:` version, or stop with a message.
    let repo_bundler = spec.native.as_ref().is_some_and(|o| o.bundler.is_repo_bundler());
    preflight_node_pin(&install_cwd, repo_bundler).await?;
    // A build that must leave the repo unchanged installs nothing. It stops
    // when there is nothing installed, and otherwise uses what is there.
    if spec.install.leave_repo_unchanged && !spec.install.skip_install {
        if !has_node_modules(install_cwd) {
            return Err(folder_setup_error_checked(install_cwd, &spec.install).await);
        }
        tracing::info!(
            "[bundler] leaving {} unchanged — using its installed node_modules",
            install_cwd.display()
        );
        if let Some(cmd) = spec.install.workspace_build_command.as_deref() {
            install_warnings.push(BuildWarning::new(
                "workspace_build_not_run",
                format!(
                    "Statecraft did not run `{cmd}` in {}, so that the folder stays unchanged. \
                     If the build cannot find a file from another package in the workspace, run \
                     `{cmd}` there, then try again.",
                    install_cwd.display()
                ),
            ));
        }
        return Ok(install_warnings);
    }
    // Snapshot the working tree around the whole install branch, so whatever
    // the install writes into the repo is named rather than silent (#294).
    // Outside the branches on purpose: a custom `installCommand` is the arm
    // most likely to write, and it is the one arm with no package-manager
    // knowledge to guard it. Diffed after `LockfileGuard` has dropped, so a
    // lockfile it already restored is not reported.
    let repo_writes = RepoWriteProbe::capture(spec.repo_root);
    if spec.install.skip_install {
        // No-op. Vite will fail later with a clear error if dependencies
        // really are missing — that's the engineer's signal that they
        // need to remove --skip-install or run install themselves.
    } else if let Some(cmd) = spec.install.install_command.as_deref() {
        tracing::info!(
            "[bundler] running custom install command in {}",
            install_cwd.display()
        );
        // A custom command is an opaque shell string, so only the base entry
        // is deliverable (as an env var). Report the scoped entries the same
        // way the package-manager arms do, keyed on whichever manager the
        // command names.
        if let Some(pm) = cmd.split_whitespace().next().and_then(PackageManager::from_str_opt) {
            install_warnings.extend(registry_support_warnings(&spec.install.registry, pm));
        }
        clear_install_done(install_cwd, &spec.install);
        run_install_command(
            &install_cwd,
            spec.repo_root,
            &spec.scratch,
            cmd,
            &spec.install.registry,
            registry,
        )
        .await?;
        record_install_done(install_cwd, &spec.install);
    } else if force_install_for_workspace_build || !packages_installed(install_cwd, &spec.install) {
        // The package manager comes from statecraft.yaml or package.json.
        // Nothing declares one: stop and say where to declare it.
        let mut toolchain = resolve_toolchain(install_cwd, &spec.install)?;
        // Make sure the package manager can run before it is spawned,
        // routing the install through Corepack when the bare binary is missing.
        // Stops, offering `npm install -g corepack`, when Corepack is missing
        // too. May flip `toolchain.corepack`.
        preflight_package_manager(&mut toolchain, install_cwd).await?;
        tracing::info!(
            "[bundler] running {} install in {} (run_install_scripts={}; force_for_workspace_build={})",
            toolchain.package_manager.binary(),
            install_cwd.display(),
            run_install_scripts,
            force_install_for_workspace_build,
        );
        install_warnings.extend(registry_support_warnings(
            &spec.install.registry,
            toolchain.package_manager,
        ));
        clear_install_done(install_cwd, &spec.install);
        install_deps(
            &install_cwd,
            spec.repo_root,
            &spec.scratch,
            &toolchain,
            run_install_scripts,
            &spec.install.registry,
            registry,
        )
        .await?;
        record_install_done(install_cwd, &spec.install);
    } else {
        tracing::info!(
            "[bundler] skipping install — node_modules already populated at {}",
            install_cwd.display()
        );
    }
    if let Some(w) = repo_write_warning(&repo_writes) {
        install_warnings.push(w);
    }
    Ok(install_warnings)
}

/// Run the manifest's `install.workspaceBuildCommand`, then check the entry and
/// any path aliases exist. Shared like [`install_phase`].
pub(super) async fn workspace_build_phase(
    spec: &LiveBundleSpec<'_>,
    install_cwd: &Path,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<(), ImportError> {
    if let Some(cmd) = spec.install.workspace_build_command.as_deref() {
        // The command is not run, so its output is not checked either. An
        // entry it should have made, and that is missing, stops the build
        // with the command to run. `install_phase` warns about the rest.
        if spec.install.leave_repo_unchanged {
            if !spec.entry_abs.exists() && spec.entry_source.is_none() {
                return Err(ImportError {
                    command: None,
                    title: FOLDER_SETUP_NEEDED_TITLE.to_string(),
                    detail: format!(
                        "The build entry {} does not exist. `{cmd}` makes it, and Statecraft does not \
                         run that command in your folder without asking. Run this in {}, then try \
                         again:\n\n  {cmd}",
                        spec.entry_abs.display(),
                        install_cwd.display(),
                    ),
                    suggestion: None,
                    log_path: None,
                });
            }
            return Ok(());
        }
        tracing::info!(
            "[bundler] running workspace build command in {}",
            install_cwd.display()
        );
        run_workspace_build_command(&install_cwd, &spec.scratch, cmd, manifest_pm_pin(&spec.install), registry).await?;

        // Deferred entry-existence check (issue #249). `load_manifest` skips
        // its parse-time check when a workspace build command is set, because
        // the entry is allowed to be that command's output, and this is the
        // first moment the question has a real answer.
        if !spec.entry_abs.exists() {
            let entry_rel = spec
                .entry_abs
                .strip_prefix(spec.repo_root)
                .unwrap_or(&spec.entry_abs)
                .to_string_lossy()
                .replace('\\', "/");
            return Err(ImportError {
                command: None,
                title: "Build entry missing after the workspace build".to_string(),
                detail: format!(
                    "`{cmd}` finished, but `{entry_rel}` still doesn't exist.",
                ),
                suggestion: Some(format!(
                    "Your `build.entry` points at a build artifact, which is supported — but the \
                     workspace build command has to actually produce it. Check what `{cmd}` writes \
                     (its own vite/tsup/rollup config's `outDir` + output filename, which is often \
                     `.js`/`.cjs` rather than `.mjs`, or a `dist/` under the repo root rather than \
                     the package) and point `build.entry` at that exact path. The build log below \
                     has the command's output."
                )),
                log_path: None,
            });
        }

        // Same deferral for `aliases:`. An alias may point at something this
        // command generates. The Nuxt shape needs exactly that (`#build` is
        // a copied `.nuxt/`, `#imports` a generated shim), so
        // `load_manifest` skips its existence check whenever a workspace
        // build command is set, and this is where the question gets its
        // real answer.
        for alias in &spec.aliases {
            // An inline alias has nothing on disk to check; we synthesise it
            // into the scratch ourselves. With the old two-field model this
            // arm joined an empty path onto repo_root, which exists, so the
            // check passed for the wrong reason.
            let AliasTarget::Path(alias_path) = &alias.target else {
                continue;
            };
            let resolved = spec.repo_root.join(alias_path);
            if !resolved.exists() {
                return Err(ImportError {
                    command: None,
                    title: format!("Alias `{}` points at nothing", alias.name),
                    detail: format!(
                        "`{cmd}` finished, but `{}` (from `aliases:`) still doesn't exist.",
                        alias_path,
                    ),
                    suggestion: Some(format!(
                        "An alias is allowed to point at a path the workspace build command                          generates — but the command has to actually produce it. Check what                          `{cmd}` writes and point `{}` at that exact path, or drop the alias.                          The build log below has the command's output.",
                        alias.name,
                    )),
                    log_path: None,
                });
            }
        }
    }
    Ok(())
}

fn remove_orphaned_root_scratch(repo_root: &Path, scratch: &Path) {
    let (Some(slug), Some(base)) = (
        scratch.file_name(),
        scratch.parent().and_then(|p| p.file_name()),
    ) else {
        return;
    };
    // A scratch outside the repo (`statecraft publish --scratch-dir`) has no
    // repo-root predecessor. Only the two named scratch bases ever did.
    if base != LIVE_SCRATCH_DIR && base != CI_SCRATCH_DIR {
        return;
    }
    let legacy = repo_root.join(base).join(slug);
    if legacy == scratch || !legacy.join(".toolchain-pkg-json.cache").is_file() {
        return;
    }
    match fs::remove_dir_all(&legacy) {
        Ok(()) => tracing::info!(
            "[bundler] removed the orphaned repo-root scratch at `{}` — this slug now builds in `{}`",
            legacy.display(),
            scratch.display(),
        ),
        Err(e) => tracing::debug!(
            "[bundler] couldn't remove the orphaned scratch at `{}`: {e}",
            legacy.display()
        ),
    }
}

/// Create a build's `<base>/<slug>/` scratch with its `.gitignore`. Safe to
/// call again: the scratch's installed toolchain is kept across rebuilds.
pub(super) fn ensure_local_scratch_dir(scratch: &Path) -> std::io::Result<()> {
    create_build_folder(scratch)
}

/// Create a folder that Statecraft builds in. When the folder is inside
/// Statecraft's own `.statecraft-live-build` or `.statecraft-ci-build`
/// folder, that folder gets a `.gitignore` holding `*` before anything is
/// made in it, so the repo's `git status` never shows it. This covers a
/// build's `<base>/<slug>/` folder and a dev server's
/// `<base>/<slug>/serve/` folder. Every path that makes such a folder comes
/// through here.
///
/// A build that finishes at the same moment removes the `.gitignore` and its
/// folder when they hold nothing else (see [`remove_empty_scratch`]), so the
/// `.gitignore` is checked again once `dir` exists. Git does not list empty
/// folders, so the repo looks unchanged throughout.
///
/// A folder outside those, such as `--scratch-dir /tmp/out`, gets no
/// `.gitignore`, and nothing is written into its parent.
pub fn create_build_folder(dir: &Path) -> std::io::Result<()> {
    let base = dir.ancestors().take(3).find(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == LIVE_SCRATCH_DIR || n == CI_SCRATCH_DIR)
    });
    if let Some(base) = base {
        fs::create_dir_all(base)?;
        seed_build_gitignore(base);
    }
    fs::create_dir_all(dir)?;
    if let Some(base) = base {
        seed_build_gitignore(base);
    }
    Ok(())
}

/// Write `*` to the `.gitignore` in Statecraft's build folder `base`. `*`
/// also ignores the `.gitignore` itself. A file holding an older seed (`*`
/// then `!.gitignore`, which left the folder visible) is rewritten.
fn seed_build_gitignore(base: &Path) {
    let gi = base.join(".gitignore");
    let seeded = fs::read_to_string(&gi).ok();
    if seeded.is_none() || seeded.as_deref() == Some("*\n!.gitignore\n") {
        if let Err(e) = fs::write(&gi, "*\n") {
            tracing::warn!("[bundler] could not write {}: {e}", gi.display());
        }
    }
}

/// Conventional paths the CLI / tray surface as hint text when asking
/// the user where their Tailwind globals CSS lives. The list never feeds
/// a default — `probe_local_tailwind` (the old silent-decision form)
/// was deleted, and even seeding the prompt's default with a scanned hit
/// turned out to bite (users Enter through and ship the auto-picked path
/// even when it's wrong for a monorepo subpackage). The list survives
/// only so the prompt can print "Conventional locations checked: …" as
/// orientation.
pub const TAILWIND_GLOBALS_CSS_CONVENTIONS: &[&str] = &[
    "src/index.css",
    "src/styles/globals.css",
    "src/app/globals.css",
    "app/globals.css",
    "styles/globals.css",
];

/// Conventional paths the CLI / tray surface as hint text for the
/// `tailwind.config.*` location. Same hint-only semantics as
/// [`TAILWIND_GLOBALS_CSS_CONVENTIONS`].
pub const TAILWIND_CONFIG_CONVENTIONS: &[&str] = &[
    "tailwind.config.js",
    "tailwind.config.ts",
    "tailwind.config.mjs",
    "tailwind.config.cjs",
    "tailwind.config.mts",
    "tailwind.config.cts",
];

/// Collect every conventional globals-CSS path that exists on disk
/// inside `repo_root`. Used by the CLI to compose a hint line above the
/// prompt — e.g. "Conventional globals locations found: src/index.css,
/// app/globals.css". The empty case is the caller's signal to print the
/// full conventional list as "checked but not found" orientation.
pub fn existing_tailwind_globals(repo_root: &Path) -> Vec<&'static str> {
    TAILWIND_GLOBALS_CSS_CONVENTIONS
        .iter()
        .copied()
        .filter(|rel| repo_root.join(rel).is_file())
        .collect()
}

/// Collect every conventional tailwind.config.* path that exists on
/// disk inside `repo_root`. Hint-text-only — see
/// [`existing_tailwind_globals`].
pub fn existing_tailwind_config(repo_root: &Path) -> Vec<&'static str> {
    TAILWIND_CONFIG_CONVENTIONS
        .iter()
        .copied()
        .filter(|rel| repo_root.join(rel).is_file())
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn write_local_scratch_files(
    scratch: &Path,
    repo_root: &Path,
    entry_abs: &Path,
    entry_source: Option<&str>,
    frame_abs: Option<&Path>,
    frame_source: Option<&str>,
    frame_language: Option<&str>,
    frame_install_abs: Option<&Path>,
    frame_install_source: Option<&str>,
    globals_css: &[PathBuf],
    tailwind_config: Option<&Path>,
    tailwind_mode: TailwindMode,
    tailwind_content: &[String],
    user_peers: &[String],
    framework: Framework,
    vue_version: &str,
    scss_shared: &[String],
    scss_load_paths: &[String],
    aliases: &[BundleAlias],
    resolve_conditions: &[String],
    defines: &[(String, String)],
    css_engine: Option<&crate::importer::css_engines::CssEngineSpec>,
    css_engine_imports: &[String],
    css_engine_imports_replace_defaults: bool,
    unocss_build: Option<&UnocssBuildSpec>,
    unocss_extra_safelist: &[String],
    plugins_abs: Option<&Path>,
    plugins_source: Option<&str>,
    extra_packages: &std::collections::BTreeMap<String, String>,
) -> Result<(), ImportError> {
    // Extra Vite plugins. Two mutually-exclusive routes to one import
    // specifier, mirroring `frame` / `frameSource` (the manifest loader
    // rejects both at once).
    //
    // The inline form is written to its own scratch module. Its bare imports
    // (`unplugin-auto-import/vite`) resolve by walking up from the scratch dir,
    // which sits inside the repo, so they find the version the repo's own
    // config was written against, with no pinning or guessing. A missing
    // package fails the build and names it. A subdirectory app resolves too:
    // the scratch nests under `install.installCwd` (see `scratch_dir_for`), so
    // the walk hits `<installCwd>/node_modules` on its first hop and the repo
    // root after it.
    // Inline alias shims. Swept before writing so a removed or reordered alias
    // cannot leave a stale file behind. The scratch must describe the current
    // config exactly, which is what `verify_scratch_snapshot_or_rewrite` also
    // protects.
    if let Ok(entries) = fs::read_dir(scratch) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("statecraft.alias.") && name.ends_with(".ts") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    for alias in aliases {
        let (AliasTarget::Source(source), Some(filename)) =
            (&alias.target, alias.scratch_filename_if_inline())
        else {
            continue;
        };
        // Same contract as frameSource/pluginsSource: the author writes
        // relative specifiers against the repo root, and we re-base them to
        // the scratch.
        let rewritten = rewrite_relative_specifiers(source, scratch, repo_root);
        let mut body = String::new();
        body.push_str(&format!(
            "// Synthesised by statecraft from the `{}` entry in aliases[].source.\n",
            alias.name
        ));
        body.push_str("// Do not edit; the daemon overwrites this on every build.\n");
        body.push_str(&rewritten);
        if !body.ends_with('\n') {
            body.push('\n');
        }
        fs::write(scratch.join(&filename), body)
            .map_err(|e| ImportError::plain(format!("Couldn't write {filename}"), e.to_string()))?;
    }

    let extra_plugins_spec: Option<String> = if let Some(source) = plugins_source {
        let rewritten = rewrite_relative_specifiers(source, scratch, repo_root);
        let filename = "statecraft.plugins.mjs";
        let mut body = String::new();
        body.push_str("// Synthesised by statecraft from build.pluginsSource.\n");
        body.push_str("// Do not edit; the daemon overwrites this on every build.\n");
        body.push_str(&rewritten);
        if !body.ends_with('\n') {
            body.push('\n');
        }
        fs::write(scratch.join(filename), body).map_err(|e| {
            ImportError::plain(format!("Couldn't write {}", filename), e.to_string())
        })?;
        Some(format!("./{filename}"))
    } else {
        plugins_abs.map(|abs| {
            let rel = pathdiff_from(scratch, abs);
            let as_str = rel.to_string_lossy().replace('\\', "/");
            if as_str.starts_with('.') {
                as_str
            } else {
                format!("./{as_str}")
            }
        })
    };
    // True when UnoCSS is plausibly in the build, either from our own
    // `unocss.build:` block or from an author-written plugin call in
    // `build.pluginsSource:`. Both routes need the same two things from us.
    // Until 2026-09-04 the safelist below was gated on this while
    // `virtual:uno.css` was gated on the block alone, so a `pluginsSource`
    // build ran the plugin, scanned the safelist and generated the CSS but
    // imported none of it: the bundle shipped with every utility missing
    // and no error anywhere. Measured on `elk-zone/elk`: 170 B against
    // 146,408 B for the same config.
    let unocss_active = unocss_build.is_some()
        || plugins_source.is_some_and(|src| plugins_source_imports_unocss(src));
    let entry_imports = compute_entry_imports(
        css_engine,
        css_engine_imports,
        css_engine_imports_replace_defaults,
        unocss_build,
        unocss_active,
    );
    let unocss_safelist = if unocss_active {
        synthesise_unocss_safelist_module(
            &harvest_theme_colors(
                &unocss_build
                    .map(|u| {
                        u.globals_css
                            .iter()
                            .map(|p| repo_root.join(p))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default(),
            ),
            unocss_extra_safelist,
        )
    } else {
        None
    };
    let entry = synthesise_local_entry(
        scratch,
        repo_root,
        entry_abs,
        entry_source,
        frame_abs,
        frame_source,
        frame_language,
        frame_install_abs,
        frame_install_source,
        framework,
        &entry_imports,
        unocss_safelist.as_deref(),
    )?;
    // React's synthesised entry historically gets `.tsx` even though it
    // contains no JSX (just imports + re-exports), kept for back-compat
    // with the existing scratch dir + Vite cache. Vue uses `.ts` so the
    // SFC plugin doesn't try to JSX-parse it.
    let entry_filename = match framework {
        Framework::React => "bundle-entry.tsx",
        Framework::Vue => "bundle-entry.ts",
    };
    fs::write(scratch.join(entry_filename), entry).map_err(|e| {
        ImportError::plain(format!("Couldn't write {}", entry_filename), e.to_string())
    })?;

    fs::write(
        scratch.join("process-shim.js"),
        "const envProxy = new Proxy({ NODE_ENV: 'production' }, { get(t, k) { return k in t ? t[k] : undefined; } });\n\
         if (typeof globalThis.process === 'undefined') { globalThis.process = { env: envProxy }; }\n\
         else if (typeof globalThis.process.env === 'undefined') { globalThis.process.env = envProxy; }\n",
    )
    .map_err(|e| ImportError::plain("Couldn't write process-shim.js", e.to_string()))?;

    // Vite stays on the same major. The plugin chain swaps based on
    // framework: React uses `@vitejs/plugin-react`; Vue uses
    // `@vitejs/plugin-vue` + `@vue/compiler-sfc` (the SFC compiler is a
    // peer of plugin-vue). The Tailwind v4 plugin stays the same either
    // way, since Tailwind is CSS-side and framework-agnostic.
    //
    // sass-embedded is bundled unconditionally for both frameworks: SCSS
    // sources are common in Vue (`<style lang="scss">`) and React
    // (component-scoped `.scss` files in payload, focalboard, etc.), and
    // Vite errors out with a confusing "sass-embedded not found" message
    // when missing. It costs about 1 MB to install (cached after the first
    // build), and omitting it fails every SCSS-using project on its first
    // build, which costs far more. Round-2 onboarding hit this on
    // payload-ui and focalboard despite round-1 already fixing Vue.
    // Build the devDeps map programmatically so optional pieces
    // (Tailwind v4 plugin, CSS-in-JS engine packages) compose cleanly.
    // BTreeMap keeps the resulting JSON keys sorted for stable
    // toolchain-marker hashing: any new addition (e.g. CSS engine flip)
    // changes the bytes and triggers the marker-mismatch reinstall.
    let mut dev_deps: std::collections::BTreeMap<&str, &str> =
        std::collections::BTreeMap::new();
    // Vite 7, not 5 and not 8. Hook filters (the `transform: { filter, handler }`
    // form) are supported from Vite 6.3 and Rollup 4.38 only; under an older
    // Vite such a hook is not invoked and does not error. Any plugin published
    // from 2025 onward can therefore no-op silently, which is the failure this
    // bundler exists to avoid: a green build whose bundle is wrong. Vite 8
    // moved to Rolldown and broke the plugin API the other way (`moduleType` now
    // required from load/transform, several hooks removed), so 7 is the version
    // that reads both old and new plugins.
    dev_deps.insert("vite", "^7.3.6");
    dev_deps.insert("vite-tsconfig-paths", "^5.1.0");
    dev_deps.insert("sass-embedded", "^1.83.0");
    match framework {
        Framework::React => {
            // 5.x is the line whose peer range covers Vite 7 (4.x caps below it,
            // 6.x requires Vite 8).
            dev_deps.insert("@vitejs/plugin-react", "^5.2.0");
        }
        Framework::Vue => {
            // 6.x peers `^5 || ^6 || ^7 || ^8`; 5.x is Vite 5 only.
            dev_deps.insert("@vitejs/plugin-vue", "^6.0.0");
            // Vue TSX/JSX components. `@vitejs/plugin-vue` compiles SFCs and
            // nothing else, so a design system whose components are authored as
            // `defineComponent` plus a JSX `render()` (Ant Design Vue's own
            // source shape) got esbuild's React JSX factory and failed to
            // build, with no useful cue.
            //
            // Added unconditionally rather than left to
            // `build.pluginsSource`: deciding whether the module graph contains
            // a `.tsx` requires the build that has not run yet, and the agent
            // reaches for `pluginsSource` only when it sees a free identifier,
            // while this failure is a build error. The plugin's transform
            // filters `/\.[jt]sx$/`, so it is inert for a repo with no JSX.
            //
            // 5.x is current; there is no 6.x. Its peer range is
            // `^5 || ^6 || ^7 || ^8`, so the current major already covers Vite
            // 7 and the version does not track `@vitejs/plugin-vue`'s.
            dev_deps.insert("@vitejs/plugin-vue-jsx", "^5.1.6");
            // Exact pin (a bare version is exact in npm semver), not `^3.5.0`.
            // The SFC compiler family (`@vue/compiler-core/-dom/-ssr`) releases
            // in lockstep with `vue` at the same version, and `compiler-sfc`
            // declares exact deps on its siblings, so an exact pin to the
            // in-iframe runtime version pulls a long-published, fully-propagated
            // set instead of floating to a just-published patch (#177). The
            // value is `vue_version` (manifest override) or `DEFAULT_VUE_VERSION`.
            dev_deps.insert("@vue/compiler-sfc", vue_version);
        }
    }
    if matches!(tailwind_mode, TailwindMode::V4) {
        // `@tailwindcss/vite` peer-imports `tailwindcss` itself; pinning
        // only the Vite plugin leaves the resolver unable to find the
        // runtime.
        dev_deps.insert("@tailwindcss/vite", "^4.0.0");
        dev_deps.insert("tailwindcss", "^4.0.0");
    }
    if matches!(tailwind_mode, TailwindMode::V3) {
        // Same logic as V4: the scratch's postcss.config.js requires
        // `tailwindcss` via Node's createRequire from the scratch's
        // location, which walks parent dirs from /tmp/scratch-... and
        // never reaches the user's repo node_modules. So we pin
        // tailwindcss + autoprefixer + postcss in the scratch's own
        // deps, rather than relying on the user's tailwindcss: that only
        // works when the user's repo happens to be a parent of
        // /tmp/scratch on disk, which is never true for CI publish
        // (scratch is under /tmp, repo is wherever the daemon / agent
        // clone landed).
        dev_deps.insert("tailwindcss", "^3.4.0");
        dev_deps.insert("autoprefixer", "^10.4.0");
        dev_deps.insert("postcss", "^8.4.0");
    }
    if let Some(engine) = css_engine {
        for (pkg, version) in engine.npm_devdeps {
            dev_deps.insert(pkg, version);
        }
    }
    // UnoCSS dedicated-block wiring: when `unocss.build:` is present,
    // add `unocss` + each declared preset package to scratch devDeps.
    // The Vite plugin itself (`unocss/vite`) ships from the `unocss`
    // package, so no separate `@unocss/vite` install is needed (mirrors
    // how Tailwind v4 ships `@tailwindcss/vite` separately from
    // `tailwindcss`). Presets are individually installed because
    // UnoCSS's lazy resolution requires them at runtime; bundling
    // every preset preemptively would inflate the scratch.
    let mut unocss_preset_devdeps: Vec<(String, String)> = Vec::new();
    if let Some(uno) = unocss_build.filter(|u| u.wires_the_plugin()) {
        // 66.x, because `@unocss/vite@0.65.4`'s peer range stops at Vite 6.
        dev_deps.insert("unocss", "^66.9.1");
        for preset in &uno.presets {
            // `uno`, `attributify`, `icons`, etc. → `@unocss/preset-<name>`.
            // Pin to the same minor as `unocss` itself so peer resolution
            // doesn't trip.
            unocss_preset_devdeps.push((format!("@unocss/preset-{}", preset), "^66.9.1".to_string()));
        }
        for (pkg, version) in &unocss_preset_devdeps {
            dev_deps.insert(pkg.as_str(), version.as_str());
        }
    }
    // Author-declared scratch packages last, so a manifest can override a
    // pin we chose (a repo whose plugins need a specific Vite-plugin major,
    // say) rather than silently losing to it.
    for (name, range) in extra_packages {
        dev_deps.insert(name.as_str(), range.as_str());
    }
    let mut pkg_json = String::from("{\n  \"name\": \"statecraft-scratch\",\n  \"type\": \"module\",\n  \"private\": true,\n  \"devDependencies\": {\n");
    let entries: Vec<(&&str, &&str)> = dev_deps.iter().collect();
    for (i, (k, v)) in entries.iter().enumerate() {
        let comma = if i + 1 == entries.len() { "" } else { "," };
        pkg_json.push_str(&format!("    \"{}\": \"{}\"{}\n", k, v, comma));
    }
    pkg_json.push_str("  }\n}\n");
    assert_devdep_ranges_resolvable(dev_deps.iter().map(|(k, v)| (*k, *v)), extra_packages)?;
    fs::write(scratch.join("package.json"), &pkg_json)
        .map_err(|e| ImportError::plain("Couldn't write scratch package.json", e.to_string()))?;

    // PostCSS config: emitted whenever Tailwind v3 is wired, or the
    // CSS-in-JS engine contributes plugins (Panda's `@pandacss/postcss`).
    // Both paths can co-exist in the same file: when Panda is selected
    // alongside Tailwind v3, the generated config lists both plugins.
    let engine_postcss: &[&str] = css_engine
        .map(|e| e.postcss_plugins)
        .unwrap_or(&[]);
    if matches!(tailwind_mode, TailwindMode::V3) || !engine_postcss.is_empty() {
        // When the agent supplied `tailwind.build.content` globs in the
        // manifest (V3 + non-empty array), write a wrapper config in
        // the scratch that uses the user's config as a preset and
        // adds those globs. PostCSS points at the wrapper instead of
        // the user's config directly. No filesystem-walk guessing on
        // our end.
        //
        // The wrapper is written for every v3 build that has a config,
        // not just ones with agent-supplied content globs, because it
        // now also carries the utility safelist, and a state's classes
        // need that whether or not the DS came with extra content paths.
        // With no globs the `content: []` is inert: Tailwind stacks
        // preset content over config content, so the user's own paths
        // still apply exactly as they did before.
        let effective_tailwind_config: Option<PathBuf> =
            if matches!(tailwind_mode, TailwindMode::V3) && tailwind_config.is_some() {
                Some(write_tailwind_v3_wrapper(
                    scratch,
                    tailwind_config.unwrap(),
                    tailwind_content,
                    &harvest_theme_colors(globals_css),
                )?)
            } else {
                tailwind_config.map(|p| p.to_path_buf())
            };
        let body = synthesise_postcss_config_combined(
            repo_root,
            effective_tailwind_config.as_deref(),
            tailwind_mode,
            engine_postcss,
        );
        fs::write(scratch.join("postcss.config.js"), body).map_err(|e| {
            ImportError::plain("Couldn't write postcss.config.js", e.to_string())
        })?;
    } else if let Some(repo_config) = find_repo_postcss_config(repo_root) {
        // Neither Tailwind v3 nor a CSS engine owns PostCSS, so the repo's own
        // config applies. Vite would otherwise load it directly and reject the
        // Next.js plugin shapes, so load it through a wrapper that converts them.
        fs::write(
            scratch.join("postcss.config.js"),
            synthesise_repo_postcss_wrapper(&repo_config, tailwind_mode),
        )
        .map_err(|e| ImportError::plain("Couldn't write postcss.config.js", e.to_string()))?;
    }

    // For local builds we don't have an importer-detected components_dirs
    // list, so v4 `@source` directives only get the user's `src/` catch-all
    // (handled by `synthesise_index_css_inner` itself).
    fs::write(
        scratch.join("index.css"),
        synthesise_index_css_inner(repo_root, scratch, globals_css, &[], tailwind_mode),
    )
    .map_err(|e| ImportError::plain("Couldn't write index.css", e.to_string()))?;

    fs::write(
        scratch.join("vite.config.mjs"),
        synthesise_vite_config_with_peers(
            repo_root,
            tailwind_mode,
            user_peers,
            framework,
            entry_filename,
            entry_abs,
            scss_shared,
            scss_load_paths,
            aliases,
            resolve_conditions,
            defines,
            css_engine,
            unocss_build,
            extra_plugins_spec.as_deref(),
            extra_packages,
        ),
    )
    .map_err(|e| ImportError::plain("Couldn't write vite.config.mjs", e.to_string()))?;

    Ok(())
}

/// In-memory snapshot of the scratch files that configure the build, captured
/// right after `write_local_scratch_files` returned. Pairs with
/// [`verify_scratch_snapshot_or_rewrite`] to detect (and recover from)
/// any external mutation of the scratch between the initial write and
/// the vite build kicking off.
///
/// Files captured:
/// - `package.json` — drives the scratch's devDeps (including
///   `@tailwindcss/vite` + `tailwindcss` in v4 mode).
/// - `index.css` — the entry CSS vite pulls in (`@import "tailwindcss"`
///   for v4, the user's `@tailwind` directives for v3).
/// - `vite.config.mjs` — the resolved vite config (plugins, externals,
///   resolve conditions, etc.).
/// - `postcss.config.js` — present only when `tailwind_mode == V3`;
///   embeds the user's `tailwind.config.*` path.
///
/// The other scratch files (`bundle-entry.tsx` / `.ts`,
/// `process-shim.js`) aren't snapshotted: a bundle-entry corruption
/// would surface as an unrelated build failure rather than the silent
/// theme-tokens-only output the original Plane regression had.
struct ScratchSnapshot {
    package_json: Option<(PathBuf, String)>,
    index_css: Option<(PathBuf, String)>,
    vite_config: Option<(PathBuf, String)>,
    postcss_config: Option<(PathBuf, String)>,
}

fn capture_scratch_snapshot(
    scratch: &Path,
    tailwind_mode: TailwindMode,
) -> std::io::Result<ScratchSnapshot> {
    let read_pair = |name: &str| -> std::io::Result<(PathBuf, String)> {
        let p = scratch.join(name);
        let body = fs::read_to_string(&p)?;
        Ok((p, body))
    };
    let package_json = Some(read_pair("package.json")?);
    let index_css = Some(read_pair("index.css")?);
    let vite_config = Some(read_pair("vite.config.mjs")?);
    let postcss_config = if matches!(tailwind_mode, TailwindMode::V3) {
        Some(read_pair("postcss.config.js")?)
    } else {
        None
    };
    Ok(ScratchSnapshot {
        package_json,
        index_css,
        vite_config,
        postcss_config,
    })
}

/// Re-read each file the snapshot covers and rewrite from the
/// captured content on mismatch. Logs a `tracing::warn!` per file that
/// diverged, so anything that clobbers the scratch between
/// `write_local_scratch_files` and `run_vite_build` still surfaces a
/// diagnostic without crashing the build; the rewrite makes vite see
/// the correct state regardless of what touched it. Best-effort: an I/O
/// error reading or writing is logged but doesn't fail the build.
fn verify_scratch_snapshot_or_rewrite(snapshot: &ScratchSnapshot) {
    let check = |label: &str, pair: Option<&(PathBuf, String)>| {
        let Some((path, expected)) = pair else {
            return;
        };
        let current = match fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(
                    "[bundler] defensive scratch re-verify: {label} at {} unreadable ({e}), rewriting from snapshot",
                    path.display(),
                );
                let _ = fs::write(path, expected);
                return;
            }
        };
        if current != *expected {
            tracing::warn!(
                "[bundler] defensive scratch re-verify: {label} at {} diverged from post-write snapshot — rewriting (current_len={}, expected_len={})",
                path.display(),
                current.len(),
                expected.len(),
            );
            if let Err(e) = fs::write(path, expected) {
                tracing::warn!(
                    "[bundler] defensive scratch re-verify: rewrite of {label} failed: {e}"
                );
            }
        }
    };
    check("package.json", snapshot.package_json.as_ref());
    check("index.css", snapshot.index_css.as_ref());
    check("vite.config.mjs", snapshot.vite_config.as_ref());
    check("postcss.config.js", snapshot.postcss_config.as_ref());
}

/// Bundle entry for local sources. Far simpler than [`synthesise_entry`]:
/// the engineer has named the entry file explicitly, so we just re-export
/// from it. If they registered a wrapper module, surface its default
/// export as the bundle's named `frameComponent` so the resolver picks it
/// up via `extractFrameComponent`.
///
/// Additional `engine_entry_imports` are side-effect imports prepended
/// to the entry so CSS-engine glue lands in the bundle even when the
/// user's own entry doesn't import it (`virtual:stylex.css` for StyleX,
/// user-declared `./styles/index.css` for Panda, `virtual:uno.css` for
/// UnoCSS, etc.). The bundler classifies each entry:
///
///   - **Relative path** (starts with `./` or `../`): the user wrote
///     it expecting resolution against the repo root, so we resolve
///     against `repo_root` and re-emit as a path that Vite resolves
///     correctly from the scratch dir.
///   - **Virtual module** (`virtual:foo.css`) or **bare specifier**
///     (`styled-system/styles.css`, `@scope/pkg/file.css`): emitted
///     verbatim; Vite plugins / package resolution handle these.
///   - **Absolute path** (starts with `/`): emitted verbatim, since it is
///     already unambiguous.
#[allow(clippy::too_many_arguments)]
/// The scratch module whose only job is to be scanned.
///
/// UnoCSS extracts class names from the text of every module Vite transforms,
/// so a file that lists them is indistinguishable, to the extractor, from a
/// component that uses them. Written as an exported const rather than a comment
/// because a minifier that strips comments would silently take the safelist
/// with it, and as a `const` the worst case is one dead array rollup drops
/// after the extractor has already read it.
fn synthesise_unocss_safelist_module(theme_colors: &[String], extra: &[String]) -> Option<String> {
    let entries = utility_surface::unocss_safelist_entries(theme_colors, extra);
    if entries.trim().is_empty() {
        return None;
    }
    Some(format!(
        "// Synthesised by statecraft. Do not edit; overwritten on every build.\n         //\n         // UnoCSS is JIT and scans this repo. A Statecraft state's source lives\n         // in Backend and is scanned by nothing, so a utility a designer types\n         // there emits no CSS and does nothing on the canvas. Listing the names\n         // here puts them in front of the extractor. Same problem, and the same\n         // answer, as the Tailwind safelist — see importer/utility_surface.rs.\n         export const STATECRAFT_SAFELIST = [\n{entries}\n];\n"
    ))
}

fn synthesise_local_entry(
    scratch: &Path,
    repo_root: &Path,
    entry_abs: &Path,
    entry_source: Option<&str>,
    frame_abs: Option<&Path>,
    frame_source: Option<&str>,
    frame_language: Option<&str>,
    frame_install_abs: Option<&Path>,
    frame_install_source: Option<&str>,
    framework: Framework,
    engine_entry_imports: &[String],
    unocss_safelist: Option<&str>,
) -> Result<String, ImportError> {
    // Inline entry: write the barrel into the scratch and re-export from there.
    // `entry_abs` is a placeholder in this arm and is never read, because no
    // such file exists in the repo.
    let entry_str = if let Some(source) = entry_source {
        let rewritten = rewrite_relative_specifiers(source, scratch, repo_root);
        let filename = "import-entry.ts";
        let mut body = String::new();
        body.push_str("// Synthesised by statecraft from build.entrySource.\n");
        body.push_str("// Do not edit; the daemon overwrites this on every build.\n");
        body.push_str(&rewritten);
        if !body.ends_with('\n') {
            body.push('\n');
        }
        fs::write(scratch.join(filename), body)
            .map_err(|e| ImportError::plain("Couldn't write import-entry.ts", e.to_string()))?;
        "./import-entry.ts".to_string()
    } else {
        let entry_rel = pathdiff_from(scratch, entry_abs);
        let entry_no_ext = strip_module_ext(&entry_rel);
        entry_no_ext.to_string_lossy().replace('\\', "/")
    };

    let mut out = String::new();
    out.push_str("// Synthesised by statecraft — re-exports your kind:local entry.\n");
    out.push_str("// Do not edit; the daemon overwrites this on every build.\n\n");
    out.push_str("import './process-shim.js';\n");
    out.push_str("import './index.css';\n");
    // CSS-engine glue imports: `virtual:stylex.css` for StyleX,
    // `virtual:uno.css` for UnoCSS, the user's `./src/styles/index.css`
    // (with Panda `@layer` directives) for Panda, etc. Placed after
    // index.css so engine-emitted CSS takes precedence over the
    // scratch's reset/globals layer, before the user re-exports so
    // every component in the bundle sees the resolved styles.
    for spec in engine_entry_imports {
        let resolved = resolve_engine_import_spec(scratch, repo_root, spec);
        out.push_str(&format!("import {:?};\n", resolved));
    }
    // UnoCSS safelist, delivered through the scanner rather than the plugin's
    // options (issue #267). UnoCSS reaches this build two ways: our own
    // `Unocss()` call from `unocss.build:`, and the author's call inside
    // `build.pluginsSource:`. Only the first is ours to add a `safelist:` to,
    // but both scan whatever passes through Vite's transform, so a module that
    // merely mentions the class names configures either one.
    //
    // The `.tsx` extension matters: UnoCSS's default `include` is
    // `/\.(vue|svelte|[jt]sx|mdx?|astro|elm|php|phtml|html)($|\?)/`, so a `.ts`
    // file is never scanned and a `.tsx` file always is, on a Vue build too,
    // where esbuild will transpile a file containing nothing but a string
    // array.
    if let Some(safelist) = unocss_safelist {
        let filename = "statecraft-safelist.tsx";
        fs::write(scratch.join(filename), safelist).map_err(|e| {
            ImportError::plain("Couldn't write statecraft-safelist.tsx", e.to_string())
        })?;
        out.push_str(&format!("import './{filename}';\n"));
    }
    out.push('\n');
    // App-install hook, re-exported as the bundle's `installFrame`. Same
    // two mutually-exclusive sources as the frame wrapper below, and the
    // same rejection in the manifest loader. Unlike the wrapper this is
    // never an SFC: it's a plain module whose default export takes the Vue
    // `app`, so the scratch file is always `.ts`.
    //
    // This line must be emitted before the entry re-export. ESM evaluates a
    // module's dependencies in the source order of its import/export-from
    // declarations, so emitting it first makes the install module's body the
    // first design-system code the bundle runs, ahead of any component module.
    // That is the only seam a bundle has for what an app gets from `main.ts`: a
    // plugin whose instance is ambient (`setActivePinia(createPinia())`,
    // `createI18n(...)`) can be set up here and will be in place when a
    // component module calls `useAppStore()` at its own module scope. In issue
    // #257, `useDevice.ts:4` in un-pany/v3-admin-vite did that and took the
    // whole bundle down at load with "Cannot read properties of undefined
    // (reading '_s')".
    //
    // The limit: a plugin with no ambient form, one that only exists per-`app`,
    // is still unreachable from a module body, and no ordering changes that.
    // Keep the offending component out of the entry instead.
    //
    // Cost: an install module that imports CSS now contributes it ahead of the
    // entry's. The scratch reset and globals layer still comes first, and a
    // `frameInstallSource` that imports a stylesheet is rare.
    if let Some(frame_install) = frame_install_abs {
        let rel = pathdiff_from(scratch, frame_install);
        let no_ext = strip_module_ext(&rel);
        let install_str = no_ext.to_string_lossy().replace('\\', "/");
        out.push_str(&format!(
            "export {{ default as installFrame }} from '{install_str}';\n"
        ));
    } else if let Some(source) = frame_install_source {
        let rewritten = rewrite_relative_specifiers(source, scratch, repo_root);
        let filename = "import-frame-install.ts";
        let mut body = String::new();
        body.push_str("// Synthesised by statecraft from build.frameInstallSource.\n");
        body.push_str("// Do not edit; the daemon overwrites this on every build.\n");
        body.push_str(&rewritten);
        if !body.ends_with('\n') {
            body.push('\n');
        }
        fs::write(scratch.join(filename), body).map_err(|e| {
            ImportError::plain(format!("Couldn't write {}", filename), e.to_string())
        })?;
        out.push_str("export { default as installFrame } from './import-frame-install.ts';\n");
    }

    out.push_str(&format!("export * from '{entry_str}';\n"));

    // Frame wrapper, re-exported as the bundle's `frameComponent`. Two
    // mutually-exclusive sources (the manifest loader rejects both at
    // once): a path to an existing module (`frame_abs`), or inline source
    // the agent authored (`frame_source`) when no such module exists.
    if let Some(frame) = frame_abs {
        let frame_rel = pathdiff_from(scratch, frame);
        let frame_no_ext = strip_module_ext(&frame_rel);
        let frame_str = frame_no_ext.to_string_lossy().replace('\\', "/");
        out.push_str(&format!(
            "export {{ default as frameComponent }} from '{frame_str}';\n"
        ));
    } else if let Some(source) = frame_source {
        // Pick the scratch frame file's extension: explicit
        // `frameLanguage` wins, else default from the framework.
        let ext = match frame_language.map(str::trim) {
            Some("jsx") => "jsx",
            Some("tsx") => "tsx",
            Some("vue") => "vue",
            _ => match framework {
                Framework::React => "tsx",
                Framework::Vue => "vue",
            },
        };
        // The agent writes the frame's relative imports (a global
        // stylesheet, repo-source providers) relative to the repo root.
        // The scratch file lives under `.statecraft-{ci,live}-build/`, so
        // each `./` / `../` specifier is rewritten to a scratch-relative
        // path, identical to the handling for the engine entry imports
        // above. Bare package specifiers (`@chakra-ui/react`) pass through
        // untouched.
        let rewritten = rewrite_relative_specifiers(source, scratch, repo_root);
        let frame_filename = format!("import-frame.{ext}");
        let mut header = String::new();
        header.push_str("// Synthesised by statecraft from build.frameSource.\n");
        header.push_str("// Do not edit; the daemon overwrites this on every build.\n");
        header.push_str(&rewritten);
        if !header.ends_with('\n') {
            header.push('\n');
        }
        fs::write(scratch.join(&frame_filename), header).map_err(|e| {
            ImportError::plain(format!("Couldn't write {}", frame_filename), e.to_string())
        })?;
        // Emit the explicit extension. Vite's default `resolve.extensions`
        // doesn't include `.vue` (the SFC plugin handles `.vue` files but the
        // extensionless-import fallback never tries it), so an extensionless
        // `./import-frame` fails to resolve for Vue frames, which broke every
        // Vue import with a frameSource. `.tsx` resolves either way, so naming
        // the extension is harmless for React and required for Vue.
        out.push_str(&format!(
            "export {{ default as frameComponent }} from './import-frame.{ext}';\n"
        ));
    }

    Ok(out)
}

/// Rewrite every `./` / `../` string literal in a source blob so it
/// resolves from the scratch dir rather than the repo root. The
/// DS-import agent authors inline `frameSource` with imports written
/// relative to the repo root (`import '../src/styles/globals.css'`),
/// but the synthesised frame file lands in the scratch dir, so a naive
/// emit would have Vite look in the wrong place. This is the same problem
/// `resolve_engine_import_spec` already solves for engine entry imports.
///
/// Lexical rather than a parser, but it reads the same spans
/// `export_shape::has_default_export` does, from `live_source::js_lex`. It used
/// to walk the characters itself with **no comment handling and no escape
/// handling** (issue #293), so an apostrophe in a `//` comment — "Vite's",
/// "doesn't" — opened what it believed was a literal and consumed up to the
/// opening quote of the next real specifier. Quote pairing was off by one from
/// there on, every remaining `./…` path was written to the scratch unrewritten,
/// and the build failed with `Could not resolve "./src/…"` under a hint blaming
/// a skipped postinstall. Found on a `frappe-ui` manifest, where deleting one
/// comment rewrote all 33 specifiers correctly.
///
/// A template literal is rewritten too, but only when it carries no `${…}`
/// interpolation: `import(`./a.ts`)` is an ordinary specifier, while
/// `import(`./locales/${lang}.json`)` is a path computed at runtime and is not
/// ours to re-root. The old scanner rewrote neither and mis-paired quotes
/// inside both.
fn rewrite_relative_specifiers(source: &str, scratch: &Path, repo_root: &Path) -> String {
    let mut out = String::with_capacity(source.len());
    let mut cursor = 0usize;
    for span in js_lex::scan(source) {
        // Everything since the previous span is code, and is copied verbatim.
        out.push_str(&source[cursor..span.start]);
        cursor = span.end;
        let js_lex::SpanKind::Literal(quote) = span.kind else {
            // A comment. Emit it unchanged: a `./path` written in prose is not
            // a specifier, and rewriting it would edit the author's words.
            out.push_str(&source[span.start..span.end]);
            continue;
        };
        let lit = span.inner(source);
        let rewritable = (lit.starts_with("./") || lit.starts_with("../"))
            && (quote != '`' || !lit.contains("${"));
        out.push(quote);
        if rewritable {
            out.push_str(&resolve_engine_import_spec(scratch, repo_root, lit));
        } else {
            out.push_str(lit);
        }
        if span.closed {
            out.push(quote);
        }
    }
    out.push_str(&source[cursor..]);
    out
}

/// Re-root every relative reference in a CSS file we are about to inline into
/// the scratch `index.css`.
///
/// Issue #296. `synthesise_index_css_inner`'s v3 and no-Tailwind arms paste a
/// `globalsCss:` file's text verbatim, and the scratch is a *sibling* of the
/// repo — so `@import './fonts/Inter/inter.css'` in
/// `packages/shared/src/style.css` resolved to nothing. The build stayed green
/// and the only signal was `font_family_not_bundled` firing afterwards, which
/// was correct and is the one reason it was caught at all. On a globals file
/// that imports a theme layer the same silence would cost the theme.
///
/// The v4 arm never had this bug: it emits `@import "<absolute path>"` instead
/// of inlining, precisely so `..` resolves against the original file. That is
/// not available here because v3 has to emit `@tailwind base/components/
/// utilities` first and CSS requires `@import` to precede every other rule, so
/// this rebases the bytes in place and the cascade order is unchanged.
///
/// Three forms carry a path: `@import "x"` / `@import url(x)`, and a bare
/// `url(x)` anywhere (backgrounds, masks, `@font-face`'s `src:`). What counts
/// as relative differs between them — see `needs_rebase`.
///
/// Only the *top* level needs this. A file reached through a rewritten
/// `@import` is resolved by postcss relative to its own location, so its own
/// relative references already work.
fn rebase_css_relative_urls(src: &str, css_path: &Path, scratch: &Path) -> String {
    let from_dir = css_path.parent().unwrap_or(css_path);
    let mut out = String::with_capacity(src.len());
    let mut rest = src;
    while let Some(hit) = next_css_reference(rest) {
        out.push_str(&rest[..hit.value_start]);
        let raw = &rest[hit.value_start..hit.value_end];
        out.push_str(&rebase_one_css_reference(raw, hit.kind, from_dir, scratch));
        rest = &rest[hit.value_end..];
    }
    out.push_str(rest);
    out
}

/// Byte range of the next path-bearing value in `s`, delimiters excluded.
struct CssReference {
    value_start: usize,
    value_end: usize,
    kind: CssRefKind,
}

/// Which syntactic form the reference came from. The two resolve differently
/// and conflating them rewrites a working stylesheet — see `needs_rebase`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum CssRefKind {
    /// `url(…)`, anywhere.
    Url,
    /// A quoted `@import` specifier.
    Import,
}

/// Find the next `url(…)` or `@import <spec>` value. Deliberately lexical, like
/// everything else that reads a user's blob here: a CSS parser would be a much
/// larger dependency for three syntactic forms.
fn next_css_reference(s: &str) -> Option<CssReference> {
    let url_at = find_url_token(s);
    let import_at = find_import_spec(s);
    match (url_at, import_at) {
        (Some(a), Some(b)) => Some(if a.value_start <= b.value_start { a } else { b }),
        (a, b) => a.or(b),
    }
}

/// `url(` … `)`, with the value's quotes counted as part of the value so the
/// rebaser can put them back exactly as written.
fn find_url_token(s: &str) -> Option<CssReference> {
    let mut from = 0usize;
    while let Some(rel) = s[from..].find("url(") {
        let at = from + rel;
        from = at + 4;
        // Word boundary on the left: `blur(` and `--my-url(` are not `url(`.
        if at > 0 {
            let prev = s.as_bytes()[at - 1];
            if prev.is_ascii_alphanumeric() || prev == b'-' || prev == b'_' {
                continue;
            }
        }
        // The value ends at the first `)` OUTSIDE the quoted span, not the
        // first `)` at all. `url("img/a(1).png")` is legal CSS, and so is an
        // unencoded `data:image/svg+xml` — both contain a paren the naive scan
        // stopped at, leaving `"img/a(1` as the value. `rebase_one_css_reference`
        // then fails its closing-quote test, treats the leading `"` as part of
        // the path, and writes a mangled unquoted path into the scratch. This
        // arm runs on every v3 / no-Tailwind globals file, so it would break a
        // stylesheet that worked.
        let Some(close_rel) = css_value_close_paren(&s[from..]) else {
            return None;
        };
        return Some(CssReference {
            value_start: from,
            value_end: from + close_rel,
            kind: CssRefKind::Url,
        });
    }
    None
}

/// Offset of the `)` that closes a `url(` value, skipping over a quoted span.
fn css_value_close_paren(after_open: &str) -> Option<usize> {
    let lead = after_open.len() - after_open.trim_start().len();
    let rest = &after_open[lead..];
    let Some(q @ ('"' | '\'')) = rest.chars().next() else {
        return after_open.find(')');
    };
    let body_at = lead + q.len_utf8();
    let close_q = find_unescaped(&after_open[body_at..], q)?;
    let after_q = body_at + close_q + q.len_utf8();
    after_open[after_q..].find(')').map(|r| after_q + r)
}

/// Offset of the first unescaped `needle` in `s`. A CSS string escapes with a
/// backslash, so `url("a\"b")` closes at the second quote, not the first.
fn find_unescaped(s: &str, needle: char) -> Option<usize> {
    let mut escaped = false;
    for (i, c) in s.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if c == '\\' {
            escaped = true;
        } else if c == needle {
            return Some(i);
        }
    }
    None
}

/// `@import` followed by its specifier — either a quoted string or a `url(…)`,
/// which `find_url_token` already covers, so only the quoted form is reported
/// here.
fn find_import_spec(s: &str) -> Option<CssReference> {
    let mut from = 0usize;
    while let Some(rel) = s[from..].find("@import") {
        let at = from + rel;
        from = at + "@import".len();
        let after = &s[from..];
        let trimmed = after.trim_start();
        let lead = after.len() - trimmed.len();
        let Some(quote) = trimmed.chars().next() else {
            continue;
        };
        if quote != '"' && quote != '\'' {
            // `@import url(...)`, or a bare/`layer()`-prefixed form. The `url(`
            // scan handles the first and the rest carry no path.
            continue;
        }
        let value_start = from + lead + quote.len_utf8();
        // Escape-aware, for the same reason as `css_value_close_paren`.
        let Some(close_rel) = find_unescaped(&s[value_start..], quote) else {
            return None;
        };
        return Some(CssReference {
            value_start,
            value_end: value_start + close_rel,
            kind: CssRefKind::Import,
        });
    }
    None
}

/// Rebase one reference's raw text, quotes and whitespace included.
fn rebase_one_css_reference(
    raw: &str,
    kind: CssRefKind,
    from_dir: &Path,
    scratch: &Path,
) -> String {
    let trimmed = raw.trim();
    let (quote, inner) = match trimmed.chars().next() {
        Some(q @ ('"' | '\'')) if trimmed.len() >= 2 && trimmed.ends_with(q) => {
            (Some(q), &trimmed[1..trimmed.len() - 1])
        }
        _ => (None, trimmed),
    };
    if !needs_rebase(inner, kind) {
        return raw.to_string();
    }
    let abs = normalise_abs_path(&from_dir.join(inner));
    let rel = pathdiff_from(scratch, &abs);
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    let rebased = if rel_str.starts_with("../") || rel_str.is_empty() {
        rel_str
    } else {
        format!("./{rel_str}")
    };
    match quote {
        // An unquoted `url()` value can contain no parens or whitespace; a
        // rebased path can contain neither either, so it stays legal.
        None => rebased,
        Some(q) => format!("{q}{rebased}{q}"),
    }
}

/// Is this reference a repo-relative path we are responsible for?
///
/// Absolute paths, `http(s):`, protocol-relative `//`, `data:` URIs and bare
/// `#fragment` references all resolve without our help, in either form.
///
/// **The two forms then diverge, and getting that wrong rewrites a stylesheet
/// that works.** A bare `url(fonts/x.woff2)` can only be relative to the
/// stylesheet — `url()` has no bare-specifier concept. A bare
/// `@import 'tailwindcss/base'` is the opposite: `postcss-import` resolves it
/// out of `node_modules`, and every Tailwind v3 globals file on disk opens with
/// one. So `@import` is rebased only when the author wrote `./` or `../`
/// explicitly, which is the same rule `resolve_engine_import_spec` applies to
/// an ESM specifier and for the same reason. Found by the negative-control
/// test, not by reasoning: the first version rewrote `tailwindcss/base` into a
/// path inside the repo and would have broken every v3 build.
fn needs_rebase(spec: &str, kind: CssRefKind) -> bool {
    if spec.is_empty() || spec.starts_with('/') || spec.starts_with('#') {
        return false;
    }
    if spec.contains("://") || spec.starts_with("data:") || spec.starts_with("//") {
        return false;
    }
    match kind {
        CssRefKind::Url => true,
        CssRefKind::Import => spec.starts_with("./") || spec.starts_with("../"),
    }
}

/// Collapse `.` and `..` in an already-absolute path, lexically.
///
/// `pathdiff_from` compares components pairwise, so a `..` left in the middle
/// of the joined path survives into the output: `<dir>/../img/y.svg` came back
/// as `../packages/shared/src/../img/y.svg`. That still resolves, but it is not
/// what the author wrote and it defeats any later string comparison. Lexical is
/// correct here because both sides are ordinary paths under the repo root that
/// the build is about to hand to postcss, which resolves them lexically too.
fn normalise_abs_path(path: &Path) -> PathBuf {
    let mut out: Vec<std::ffi::OsString> = Vec::new();
    let mut prefix = PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Normal(c) => out.push(c.to_os_string()),
            other => prefix.push(other.as_os_str()),
        }
    }
    let mut result = prefix;
    for c in out {
        result.push(c);
    }
    result
}

/// Rewrite a user-supplied entry-import specifier so it resolves
/// correctly from the scratch dir's `bundle-entry.tsx`. The user
/// writes paths relative to their repo root in `statecraft.yaml`
/// (`./src/styles/index.css`); the scratch lives at
/// `<repo>/.statecraft-{ci,live}-build/[<slug>/]` so a naive emit
/// would have Vite look in the scratch subdir instead of the repo.
///
/// Three branches:
///   1. Starts with `./` or `../` → repo-relative; re-resolve against
///      `repo_root` and emit a `pathdiff`-computed relative path
///      from the scratch dir.
///   2. Starts with `/` → absolute; pass through unchanged.
///   3. Otherwise (virtual module like `virtual:stylex.css`, bare
///      package specifier like `styled-system/styles.css`) → pass
///      through unchanged. Vite's resolver / the engine's Vite plugin
///      handles these.
fn resolve_engine_import_spec(scratch: &Path, repo_root: &Path, spec: &str) -> String {
    if spec.starts_with("./") || spec.starts_with("../") {
        let abs = repo_root.join(spec);
        let rel = pathdiff_from(scratch, &abs);
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        // pathdiff returns bare relative paths without a leading `./`;
        // ESM import statements need a path-like marker so resolvers
        // don't treat the spec as a bare package name. Add `./` for
        // siblings; leave `../` chains alone (they already start with
        // a path marker).
        if rel_str.starts_with("../") || rel_str.is_empty() {
            rel_str
        } else {
            format!("./{}", rel_str)
        }
    } else {
        spec.to_string()
    }
}

/// Does this `build.pluginsSource:` module actually import UnoCSS?
///
/// Both things we contribute for UnoCSS (the `virtual:uno.css` entry import
/// and the synthesised safelist module) are decided before the build runs,
/// and the author's plugin call is the only evidence available. A bare
/// `src.contains("unocss")` was enough while the safelist was the only
/// consequence: a false positive left a dead file in the scratch and nothing
/// else. It is not enough now that a false positive also adds `virtual:uno.css`
/// to the entry, where with no plugin to serve it the specifier resolves to
/// nothing and the build dies on an import the author never wrote.
///
/// This matches a module specifier rather than any occurrence, so a comment or
/// an identifier does not count. Deliberately not a parser: this reads a config
/// snippet we already execute, and being slightly too narrow (a specifier built
/// at runtime, say) costs a missing safelist rather than a broken build.
fn plugins_source_imports_unocss(src: &str) -> bool {
    strip_js_comments(src)
        .split(['\'', '"', '`'])
        .skip(1)
        .step_by(2)
        .any(|spec| spec == "unocss" || spec.starts_with("unocss/") || spec.starts_with("@unocss/"))
}

/// Strip `//` line comments and `/* */` block comments, leaving quoted string
/// contents alone. Tracking quotes is what stops the `//` in a URL literal
/// eating the rest of its line.
fn strip_js_comments(src: &str) -> String {
    let b: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let mut quote: Option<char> = None;
    while i < b.len() {
        let c = b[i];
        if let Some(q) = quote {
            out.push(c);
            if c == '\\' && i + 1 < b.len() {
                out.push(b[i + 1]);
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '\'' || c == '"' || c == '`' {
            quote = Some(c);
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < b.len() && b[i + 1] == '/' {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < b.len() && b[i + 1] == '*' {
            i += 2;
            while i + 1 < b.len() && !(b[i] == '*' && b[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(b.len());
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// Compute the effective list of side-effect imports to prepend to the
/// scratch bundle entry, by combining the CSS engine's registry-default
/// `entry_imports` with any user-declared `cssEngineImports` plus the
/// UnoCSS dedicated-block's contributions.
///
/// Semantics:
///   - Without `replace_defaults`: `[engine_defaults] ++ [user_extras]`.
///     This is the default: registry defaults are required for
///     the engine to function, and user_extras add resets/globals.
///   - With `replace_defaults`: `[user_extras]` only. Escape hatch for
///     non-standard setups (custom Panda `outdir`, remapped StyleX
///     virtual module, etc.).
///   - UnoCSS contributes `virtual:uno.css` whenever `unocss_active`, that
///     is, whoever built the plugin, ours or the author's in
///     `build.pluginsSource:`. The import is what carries the generated CSS
///     into the bundle, so gating it on the block alone left a
///     `pluginsSource` build generating CSS and importing none of it.
///     `unocss_build`'s own `globalsCss` entries follow, and have no
///     `pluginsSource` equivalent; that route uses `cssEngineImports:`.
///     Both are independent of the `cssEngine` field's replace_defaults
///     flag; UnoCSS rides a separate block.
fn compute_entry_imports(
    css_engine: Option<&crate::importer::css_engines::CssEngineSpec>,
    user_extras: &[String],
    replace_defaults: bool,
    unocss_build: Option<&UnocssBuildSpec>,
    unocss_active: bool,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if !replace_defaults {
        if let Some(spec) = css_engine {
            for entry in spec.entry_imports {
                out.push((*entry).to_string());
            }
        }
    }
    for entry in user_extras {
        out.push(entry.clone());
    }
    // `virtual:uno.css` is what carries the plugin's output into the bundle, and
    // it is needed whoever constructed the plugin (ours or the author's). The
    // `globalsCss` entries below are the block's own and have no `pluginsSource`
    // equivalent (that route uses the top-level `cssEngineImports:`).
    if unocss_active {
        out.push("virtual:uno.css".to_string());
    }
    if let Some(uno) = unocss_build.filter(|u| u.wires_the_plugin()) {
        for css in &uno.globals_css {
            out.push(css.clone());
        }
    }
    out
}

/// Strip a single `.tsx`/`.ts`/`.jsx`/`.js`/`.mjs`/`.cjs` extension. Falls
/// back to the original path when the extension isn't one we recognise so
/// `.css` and friends pass through unchanged.
fn strip_module_ext(p: &Path) -> PathBuf {
    match p.extension().and_then(|e| e.to_str()) {
        Some("tsx" | "ts" | "jsx" | "js" | "mjs" | "cjs") => p.with_extension(""),
        _ => p.to_path_buf(),
    }
}

/// Vite config generator that threads user-declared peers into the
/// externals list and the framework-specific Vite plugin into the plugin
/// chain. Used by `init-live`'s persistent scratch dir.
///
/// The shape is identical between frameworks except for: (1) the plugin
/// import + invocation (`@vitejs/plugin-react` vs `@vitejs/plugin-vue`),
/// (2) the externals baseline, and (3) the entry filename
/// (`bundle-entry.tsx` vs `bundle-entry.ts`: `.tsx` for React because
/// the JSX transform is happiest seeing it, `.ts` for Vue because there's
/// no JSX in the file).
/// Walk up from `entry_abs` to `repo_root` (inclusive) looking for the
/// closest `tsconfig.json`. Powers the `vite-tsconfig-paths` `projects: [..]`
/// option below: when a tsconfig is found, the plugin only follows that
/// file's own `extends` chain instead of recursively scanning the entire
/// repo. Round-2 onboarding burned on this in 5/5 big monorepos: the
/// plugin-default whole-repo scan choked on unrelated tsconfigs (e.g.
/// `apps/admin/tsconfig.json` extending an unbuilt workspace-internal
/// `@plane/typescript-config/...`) even though those tsconfigs had nothing
/// to do with the entry being bundled. Returns `None` for JS-only or
/// otherwise-tsconfig-less repos so the caller can fall back to the
/// plugin's whole-repo default (preserves prior behaviour).
fn find_entry_tsconfig(entry_abs: &Path, repo_root: &Path) -> Option<PathBuf> {
    let mut dir = entry_abs.parent()?;
    loop {
        let candidate = dir.join("tsconfig.json");
        if candidate.is_file() {
            return Some(candidate);
        }
        if dir == repo_root {
            return None;
        }
        match dir.parent() {
            Some(parent) if parent != dir => dir = parent,
            _ => return None,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn synthesise_vite_config_with_peers(
    repo_root: &Path,
    tailwind_mode: TailwindMode,
    user_peers: &[String],
    framework: Framework,
    entry_filename: &str,
    entry_abs: &Path,
    scss_shared: &[String],
    scss_load_paths: &[String],
    aliases: &[BundleAlias],
    resolve_conditions: &[String],
    user_defines: &[(String, String)],
    css_engine: Option<&crate::importer::css_engines::CssEngineSpec>,
    unocss_build: Option<&UnocssBuildSpec>,
    // Import specifier for a module whose default export is an array of extra
    // Vite plugins (`build.plugins` / `build.pluginsSource`), already resolved
    // relative to the scratch dir by the caller. Spread into the plugin array
    // after the framework plugin.
    extra_plugins_spec: Option<&str>,
    // `build.extraPackages`: the packages we install into the scratch. Only
    // the names matter here; the ranges are the scratch `package.json`'s
    // business. Drives the fallback resolver plugin below.
    extra_packages: &std::collections::BTreeMap<String, String>,
) -> String {
    let external_names = default_externals(framework, user_peers);
    let externals: Vec<String> = external_names
        .iter()
        .map(|e| format!("{:?}", e))
        .collect();
    let externals_js = externals.join(", ");
    // `build.extraPackages` names, minus anything that is already an external.
    // An external resolves at render time through the iframe importmap, so
    // serving one out of the scratch would put a second copy of `vue` (or a
    // peer that must be shared with the host) into the bundle, the exact
    // duplicate-instance class the importmap exists to prevent. A name in both
    // lists keeps its external meaning and is simply not eligible for the
    // fallback.
    let fallback_packages: Vec<&str> = extra_packages
        .keys()
        .map(|k| k.as_str())
        .filter(|name| !external_names.iter().any(|e| e == name))
        .collect();
    let repo_root_str = repo_root.to_string_lossy().replace('\\', "/");
    // `commonjsOptions.include` as a regex anchored at the repo root (issue
    // #286). Built rather than written as a glob because a real checkout path
    // routinely carries characters picomatch reads as syntax — parentheses in
    // "Application Support", brackets, braces — and one of those silently
    // matches nothing, which is the failure this key exists to stop.
    let repo_root_include = format!(
        "new RegExp({})",
        serde_json::to_string(&format!("^{}/", regex_escape(&repo_root_str)))
            .unwrap_or_else(|_| "\"^$\"".to_string())
    );
    let tailwind_import = if tailwind_mode == TailwindMode::V4 {
        "import tailwindcss from '@tailwindcss/vite';\n"
    } else {
        ""
    };
    let tailwind_plugin_line = if tailwind_mode == TailwindMode::V4 {
        "   tailwindcss(),\n"
    } else {
        ""
    };
    // UnoCSS plugin wiring (dedicated `unocss.build:` block). Mirrors
    // Tailwind v4's shape: a single import at the top + a plugin call
    // in the `plugins:` array. UnoCSS must run before `react()` so its
    // class-extraction pass catches `class=` attribute strings before
    // the React plugin compiles JSX away. The config-file path (when
    // set) is passed absolutely so UnoCSS doesn't try to resolve it
    // against the scratch dir. Presets get emitted as a literal
    // `presets: [presetUno(), presetIcons(), ...]` array, since UnoCSS
    // requires preset call expressions rather than bare strings.
    let unocss_import: String = if unocss_build.is_some_and(|u| u.wires_the_plugin()) {
        "import Unocss from 'unocss/vite';\n".to_string()
    } else {
        String::new()
    };
    let unocss_preset_imports: String = match unocss_build.filter(|u| u.wires_the_plugin()) {
        Some(uno) if !uno.presets.is_empty() => {
            let mut out = String::new();
            for preset in &uno.presets {
                // `uno` → `presetUno`; `web-fonts` → `presetWebFonts`.
                let import_name = format!(
                    "preset{}",
                    preset
                        .split('-')
                        .map(|part| {
                            let mut chars = part.chars();
                            match chars.next() {
                                Some(c) => c.to_uppercase().chain(chars).collect::<String>(),
                                None => String::new(),
                            }
                        })
                        .collect::<String>()
                );
                out.push_str(&format!(
                    "import {} from '@unocss/preset-{}';\n",
                    import_name, preset
                ));
            }
            out
        }
        _ => String::new(),
    };
    let unocss_plugin_line: String = match unocss_build.filter(|u| u.wires_the_plugin()) {
        Some(uno) => {
            let mut args: Vec<String> = Vec::new();
            if let Some(cfg) = uno.config.as_deref().filter(|s| !s.trim().is_empty()) {
                let abs = repo_root.join(cfg).to_string_lossy().replace('\\', "/");
                args.push(format!("configFile: {:?}", abs));
            }
            if !uno.presets.is_empty() {
                let entries: Vec<String> = uno
                    .presets
                    .iter()
                    .map(|p| {
                        let import_name = format!(
                            "preset{}",
                            p.split('-')
                                .map(|part| {
                                    let mut chars = part.chars();
                                    match chars.next() {
                                        Some(c) => c.to_uppercase().chain(chars).collect::<String>(),
                                        None => String::new(),
                                    }
                                })
                                .collect::<String>()
                        );
                        format!("{}()", import_name)
                    })
                    .collect();
                args.push(format!("presets: [{}]", entries.join(", ")));
            }
            let inner = if args.is_empty() {
                String::new()
            } else {
                format!("{{ {} }}", args.join(", "))
            };
            format!("   Unocss({}),\n", inner)
        }
        None => String::new(),
    };

    // CSS-in-JS engine wiring: extra imports + a plugin-array entry +
    // (Compiled / StyleX) babel plugins nested inside the React plugin.
    let css_engine_imports: String = match css_engine {
        Some(spec) => spec
            .vite_imports
            .iter()
            .map(|s| format!("{s}\n"))
            .collect::<String>(),
        None => String::new(),
    };
    let css_engine_plugin_lines: String = match css_engine {
        Some(spec) => spec
            .vite_plugins
            .iter()
            .map(|s| format!("\x20   {s},\n"))
            .collect::<String>(),
        None => String::new(),
    };
    let react_babel_plugins_arr: String = match css_engine {
        Some(spec) if !spec.react_babel_plugins.is_empty() => {
            let inner = spec.react_babel_plugins.join(", ");
            format!(", plugins: [{inner}]")
        }
        _ => String::new(),
    };

    // Extra plugins from `build.plugins` / `build.pluginsSource`. Imported as
    // a separate module rather than string-spliced into this config: the
    // author's code stays isolated, and a syntax error in it names its own
    // file instead of ours.
    //
    // Spread after the framework plugin. There is no ordering knob to
    // design: Vite plugins declare their own `enforce: 'pre' | 'post'`, so a
    // fixed position is correct. (Quasar's plugin actively depends on this:
    // its `configResolved` looks for `vite:vue` in the resolved plugin list
    // and calls `process.exit(1)` if the Vue plugin isn't already there.)
    let (extra_plugins_import, extra_plugins_line): (String, String) = match extra_plugins_spec {
        Some(spec) => (
            format!("import statecraftExtraPlugins from {spec:?};\n"),
            "   ...statecraftExtraPlugins,\n".to_string(),
        ),
        None => (String::new(), String::new()),
    };

    let (framework_import, framework_plugin_line): (String, String) = match framework {
        Framework::React => (
            "import react from '@vitejs/plugin-react';\n".to_string(),
            // Library-mode build: does not inherit the user's app-level
            // babel config. App babel configs frequently target Node (for
            // tests) or include @babel/plugin-transform-runtime which
            // leaves `regeneratorRuntime.async(...)` calls in the output
            // without a polyfill, breaking the bundle at runtime. We want
            // @vitejs/plugin-react's defaults only. CSS-in-JS engines
            // that hook in via babel (Compiled, StyleX) append to the
            // `plugins:` array here.
            format!(
                "   react({{ babel: {{ babelrc: false, configFile: false{react_babel_plugins_arr} }} }}),\n"
            ),
        ),
        Framework::Vue => (
            "import vue from '@vitejs/plugin-vue';\nimport vueJsx from '@vitejs/plugin-vue-jsx';\n"
                .to_string(),
            // plugin-vue handles SFC compilation via @vue/compiler-sfc.
            // No babel-config-bleed concerns since plugin-vue doesn't run
            // Babel; defaults are correct for library mode.
            //
            // `vueJsx()` goes after `vue()`. There is no ordering knob here,
            // for the same reason the extra-plugins spread has none: Vite
            // plugins declare their own `enforce`. It transforms only `.jsx`
            // and `.tsx`, so it is a no-op for an SFC-only design system.
            "   vue(),\n   vueJsx(),\n".to_string(),
        ),
    };

    // `resolve` block: emitted only when at least one alias or one
    // condition is supplied. Both live under the same Vite config key,
    // so we build them as inner lines and wrap once below.
    //
    // - `alias`: each entry maps to `resolve(<repo_root>, '<rel>')` so
    //   Vite (and Sass via Vite's CSS pipeline) treats relative paths
    //   as repo-anchored regardless of where the scratch dir sits.
    // - `conditions`: bare identifiers (`code`, `source`, `development`).
    //   Vite merges these with its built-in defaults at config-resolve
    //   time, so callers only list the *additional* conditions their
    //   dependencies require (Storybook's `code`, MUI's `development`,
    //   etc.).
    let alias_inner = if aliases.is_empty() {
        String::new()
    } else {
        let mut entries = String::new();
        for alias in aliases {
            // Quote the JS string keys + values via {:?} so backslashes,
            // unicode, and embedded quotes survive verbatim.
            // A key ending in `/` is Vite's prefix form: `@/utils/x`
            // becomes `<value>utils/x` by plain string replacement, so the
            // value has to end in a separator too. `path.resolve` drops
            // trailing slashes, which turned `"@/": "./src"` into
            // `<root>/srcutils/x`: a "file not found" naming a path the
            // author never wrote, from a manifest that reads correctly.
            // The trailing slash is idiomatic in the Vue ecosystem, so
            // carry it across rather than rejecting the key.
            let path_suffix = if alias.name.ends_with('/') { " + '/'" } else { "" };
            match &alias.target {
                AliasTarget::Path(p) => entries.push_str(&format!(
                    "\x20     {:?}: resolve({:?}, {:?}){},\n",
                    alias.name, repo_root_str, p, path_suffix,
                )),
                // The only thing in this config anchored on the scratch
                // rather than repo_root. Every other inline mechanism
                // (frameSource, pluginsSource) produces an ESM specifier via
                // pathdiff_from; an alias value is a path argument to
                // path.resolve, so it takes __dirname instead.
                AliasTarget::Source(_) => {
                    let filename = alias
                        .scratch_filename_if_inline()
                        .expect("Source target always yields a filename");
                    entries.push_str(&format!(
                        "\x20     {:?}: resolve(__dirname, {:?}),\n",
                        alias.name, filename,
                    ));
                }
            }
        }
        format!(
            "\x20   alias: {{\n\
             {entries}\
             \x20   }},\n"
        )
    };
    let conditions_inner = if resolve_conditions.is_empty() {
        String::new()
    } else {
        let entries: Vec<String> = resolve_conditions
            .iter()
            .map(|c| format!("{:?}", c))
            .collect();
        format!("\x20   conditions: [{}],\n", entries.join(", "))
    };
    // `resolve.extensions`: Vite's defaults plus `.vue`, for Vue builds
    // only. Vite deliberately omits `.vue` (it costs IDE and type support
    // in the app itself), so a Vue app that writes
    // `import DomainAliasForm from '@/components/DomainAliasForm'` has to
    // add it back in its own config, as modoboa, KonomiTV and vikunja all do,
    // 3 of the 22 repos in the hand-authoring pass. We emit our own config
    // and never read theirs, so those imports died with
    // `[vite:load-fallback] Could not load <path>: ENOENT`, naming a file
    // the author never wrote and giving no hint that a missing extension is
    // the cause. Appended last so `.js`/`.ts` still win when a directory
    // holds both spellings; the whole default list is restated because
    // setting `extensions` replaces it rather than extending it.
    let extensions_inner = match framework {
        Framework::Vue => "\x20   extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.vue'],\n"
            .to_string(),
        Framework::React => String::new(),
    };
    let resolve_block = if alias_inner.is_empty()
        && conditions_inner.is_empty()
        && extensions_inner.is_empty()
    {
        String::new()
    } else {
        format!(
            "\x20 resolve: {{\n\
             {alias_inner}\
             {conditions_inner}\
             {extensions_inner}\
             \x20 }},\n"
        )
    };

    // `css.postcss`: points Vite at the scratch dir's own
    // `postcss.config.js` whenever the scratch carries one (Tailwind v3,
    // or a CSS-in-JS engine that contributes PostCSS plugins like
    // Panda's `@pandacss/postcss`). This mirrors the write condition in
    // `write_local_scratch_files` exactly.
    //
    // Without this, Vite resolves its PostCSS config by searching upward
    // from `root`, which we set to the user's repo root above (for
    // vanilla-extract, issue #43). In a monorepo whose postcss config
    // lives in a sub-package (dub's `packages/ui/postcss.config.js`) or
    // which has none at the repo root, that search never reaches the
    // scratch's `postcss.config.js` sitting in a `.statecraft-*-build/`
    // subdir. The Tailwind PostCSS plugin then never runs, `@tailwind`
    // directives pass through verbatim, and the bundle ships with only
    // the inlined token CSS: every component renders unstyled (the dub
    // import that surfaced this). Passing the scratch dir as a string
    // makes Vite load `<scratch>/postcss.config.js` regardless of
    // `root`, and also guarantees v3 builds use our own wrapper config
    // (with the agent's `content` globs) instead of whatever stray
    // root-level postcss config the repo happens to have. The legacy
    // `synthesise_vite_config` doesn't need this: it sets `root` to the
    // scratch dir, so the upward search finds the config on its own.
    let engine_postcss_plugins: &[&str] =
        css_engine.map(|e| e.postcss_plugins).unwrap_or(&[]);
    // A repo PostCSS config is loaded through the scratch wrapper too
    // (`synthesise_repo_postcss_wrapper`).
    let needs_scratch_postcss = matches!(tailwind_mode, TailwindMode::V3)
        || !engine_postcss_plugins.is_empty()
        || find_repo_postcss_config(repo_root).is_some();
    let postcss_inner = if needs_scratch_postcss {
        "\x20   postcss: __dirname,\n".to_string()
    } else {
        String::new()
    };
    // css.preprocessorOptions.scss: `additionalData` (one `@use … as *` per
    // `scssShared` entry, in the manifest's order) plus the load path.
    //
    // Paths are resolved absolutely here so a shared file's own relative
    // imports (`@use "./colors" as *;`) resolve from its own directory, not
    // the scratch dir. Vite passes additionalData as a literal string
    // prepended to every SCSS block.
    //
    // Emitted as `@use` rather than `@import` (issue #249). Vite prepends this
    // as line 1 of every SCSS file, and Sass requires `@use` to precede any
    // other rule, so an injected `@import` made any file with its own `@use`
    // fail to compile ("@use rules must be written before any other rules").
    // That made `scssShared` unusable with any repo on the modern module
    // system, and one such file kills a whole bundle: twenty-ui has 2 of 129
    // (`@use 'sass:map'`), both re-exported through the barrel. `as *` keeps
    // members global and unqualified, so shared files that define variables,
    // mixins and functions resolve as they did under `@import`. One behaviour
    // change: a shared file containing real CSS rules now emits them once per
    // compilation rather than into every consumer.
    //
    // `scssShared` is a list for a separate reason (also #249): one directive
    // can only satisfy one module, and real setups inject several (twenty-ui
    // `@use`s functions, mixins and breakpoints). Multiple `@use` lines are
    // legal as long as they all precede other rules, so the two compose. Order
    // is preserved because Sass cares.
    //
    // Load paths are emitted as both `loadPaths` and `includePaths`. That
    // predates the Vite 7 bump, when the scratch was on Vite 5.4 and Sass still
    // defaulted to the legacy API (`includePaths`), with `modern-compiler`
    // (`loadPaths`) available alongside. Vite 7 removed the legacy API, so only
    // `loadPaths` is read now, but sass-embedded ignores the extra key rather
    // than rejecting it (verified: a vue3-element-admin build with both emitted
    // produces byte-identical CSS under Vite 7). Dropping `includePaths` would
    // change compilation for every existing SCSS design system in order to
    // remove a line that costs nothing.
    let scss_inner = if scss_shared.is_empty() && scss_load_paths.is_empty() {
        String::new()
    } else {
        // The additionalData string is a JS string literal containing Sass
        // `@use` directives. Escaped via {:?} so quotes/backslashes in a path
        // survive.
        let additional: String = scss_shared
            .iter()
            .map(|rel| {
                let abs_path = repo_root.join(rel).to_string_lossy().replace('\\', "/");
                format!("@use {:?} as *;\n", abs_path)
            })
            .collect();
        let load_paths: Vec<String> = scss_load_paths
            .iter()
            .map(|rel| repo_root.join(rel).to_string_lossy().replace('\\', "/"))
            .collect();
        let mut scss_opts: Vec<String> = Vec::new();
        if !additional.is_empty() {
            scss_opts.push(format!("additionalData: {:?}", additional));
        }
        if !load_paths.is_empty() {
            let rendered = load_paths
                .iter()
                .map(|p| format!("{p:?}"))
                .collect::<Vec<_>>()
                .join(", ");
            scss_opts.push(format!("loadPaths: [{rendered}]"));
            scss_opts.push(format!("includePaths: [{rendered}]"));
        }
        format!(
            "\x20   preprocessorOptions: {{\n\
             \x20     scss: {{ {} }},\n\
             \x20   }},\n",
            scss_opts.join(", "),
        )
    };
    let css_block = if postcss_inner.is_empty() && scss_inner.is_empty() {
        String::new()
    } else {
        format!(
            "\x20 css: {{\n\
             {postcss_inner}\
             {scss_inner}\
             \x20 }},\n"
        )
    };

    // Scope tsconfig-paths to the entry's own tsconfig and its `extends` chain
    // when possible, falling back to a whole-repo search when the entry has no
    // tsconfig. See `find_entry_tsconfig` above for the reasoning.
    //
    // Known limitation, out of scope here: Vite's built-in esbuild plugin also
    // walks up from each source file to find a tsconfig and parse its `extends`
    // chain, independently of vite-tsconfig-paths. `esbuild.tsconfigRaw` only
    // overrides what is passed to esbuild's transform; Vite still calls
    // `loadTsconfigJsonForFile` for `.ts`/`.tsx` sources first. (Verified by
    // inspection and by emitting `tsconfigRaw: { ... }` and observing the same
    // `[vite:esbuild] failed to resolve "extends"` failure in plane-ui and
    // dify-ui.) When the entry's own tsconfig extends an unbuilt
    // workspace-internal config package (`@plane/typescript-config/...`,
    // `@dify/tsconfig/...`), this does not help. That is the same shape as
    // round-1's dub-ui (workspace `dist/` exports that do not exist until the
    // workspace builds) and needs a separate `--workspace-build-cmd` flag.
    //
    // `ignoreConfigErrors` is set in both arms: an unparseable tsconfig
    // somewhere in the tree is not a reason to fail a build that does not
    // compile through it. baserow's `web-frontend/server/tsconfig.json` extends
    // `../.nuxt/tsconfig.server.json`, a file Nuxt generates, so on a fresh
    // clone the whole build died with `TSConfckParseError ... EXTENDS_RESOLVE`
    // naming a directory nothing in the design system imports. Path mapping
    // then degrades to that project contributing no paths, which the author can
    // recover from by declaring the alias in `aliases:`.
    let tsconfig_paths_arg = match find_entry_tsconfig(entry_abs, repo_root) {
        Some(tsconfig_path) => {
            let path_str = tsconfig_path.to_string_lossy().replace('\\', "/");
            format!("{{ projects: [{path_str:?}], ignoreConfigErrors: true }}")
        }
        None => format!("{{ root: {repo_root_str:?}, ignoreConfigErrors: true }}"),
    };
    // --- `extraPackages` fallback resolver ---------------------------
    //
    // `extraPackages` installs into the build scratch, and node resolves a
    // bare import by walking up from the importing file. So the key reaches
    // modules we write into the scratch (entrySource / pluginsSource /
    // frameSource / frameInstallSource) and nothing else. A repo-owned file
    // that needs one of those packages (Nuxt's generated
    // `<repo>/.nuxt/app.config.mjs` importing `defu`, issue #263) never
    // looks in the scratch, because the scratch is its sibling, not its
    // ancestor. Twelve correctly-installed packages changed nothing there.
    //
    // This plugin closes that gap as a fallback, never an override: normal
    // resolution runs first and wins whenever it succeeds, so a package the
    // repo can already resolve keeps the copy it was written against. Only a
    // genuine resolution failure falls through to the scratch. The override
    // shape was considered and rejected: it would force one version on every
    // consumer in the graph, so a repo where two packages legitimately need
    // different majors would break quietly, at render, on the canvas.
    //
    // Emitted only when `extraPackages` is non-empty, so a config for a build
    // without the key is byte-identical to what it was before (the scratch
    // re-verify snapshot compares these bytes).
    let (extra_package_fallback_block, extra_package_fallback_line) =
        if fallback_packages.is_empty() {
            (String::new(), String::new())
        } else {
            let names = fallback_packages
                .iter()
                .map(|n| format!("{:?}", n))
                .collect::<Vec<_>>()
                .join(", ");
            (
                format!(
                    "const SC_EXTRA_PACKAGES = new Set([{names}]);\n\
                     // The importer we re-resolve FROM. Any path inside the scratch\n\
                     // works — only its directory matters, since that is where the\n\
                     // upward node_modules walk starts. vite.config.mjs is this file.\n\
                     const SC_SCRATCH_ANCHOR = resolve(__dirname, 'vite.config.mjs');\n\
                     const scPackageNameOf = (id) => {{\n\
                     \x20 if (!id || id[0] === '.' || id[0] === '/' || id[0] === '\\0') return '';\n\
                     \x20 const parts = id.split('/');\n\
                     \x20 return id[0] === '@' ? parts.slice(0, 2).join('/') : parts[0];\n\
                     }};\n\
                     const scExtraPackageFallback = {{\n\
                     \x20 name: 'statecraft:extra-package-fallback',\n\
                     \x20 async resolveId(source, importer, options) {{\n\
                     \x20   if (!SC_EXTRA_PACKAGES.has(scPackageNameOf(source))) return null;\n\
                     \x20   // Let normal resolution win. `skipSelf` stops this plugin\n\
                     \x20   // recursing into itself.\n\
                     \x20   const normal = await this.resolve(source, importer, {{ ...options, skipSelf: true }});\n\
                     \x20   if (normal) return null;\n\
                     \x20   return this.resolve(source, SC_SCRATCH_ANCHOR, {{ ...options, skipSelf: true }});\n\
                     \x20 }},\n\
                     }};\n\
                     \n",
                ),
                "\x20   scExtraPackageFallback,\n".to_string(),
            )
        };

    let user_defines = render_user_defines(user_defines);
    format!(
        "import {{ defineConfig }} from 'vite';\n\
         {framework_import}\
         {extra_plugins_import}\
         import tsconfigPaths from 'vite-tsconfig-paths';\n\
         {tailwind_import}\
         {unocss_import}\
         {unocss_preset_imports}\
         {css_engine_imports}\
         import {{ fileURLToPath }} from 'node:url';\n\
         import {{ dirname, resolve }} from 'node:path';\n\
         \n\
         const __filename = fileURLToPath(import.meta.url);\n\
         const __dirname = dirname(__filename);\n\
         \n\
         // --- missing-export collection -------------------------------\n\
         // Rollup aborts on the FIRST named import a module doesn't export,\n\
         // so a shim that is short by five names costs five full builds to\n\
         // discover. `shimMissingExports` (set in build.rollupOptions below)\n\
         // turns each one into a SHIMMED_EXPORT log instead, so ONE build\n\
         // names them all.\n\
         //\n\
         // That makes a broken build go green, so the guard plugin below\n\
         // makes publishing one impossible: rollup only prepends the\n\
         // `_missingExportShim` literal when a shim was actually REFERENCED,\n\
         // this plugin sits in the normal bucket (so `renderChunk` runs\n\
         // before vite's esbuild minifier renames it), and `generateBundle`\n\
         // throws before anything reaches disk. A missing import that is\n\
         // declared but never referenced still builds green, exactly as it\n\
         // does today.\n\
         const scMissingExports = new Map();\n\
         let scShimReferenced = false;\n\
         let scMarkerCount = 0;\n\
         let scConflictCount = 0;\n\
         const SC_MARKER_CAP = 200;\n\
         const scMissingExportGuard = {{\n\
         \x20 name: 'statecraft:missing-export-guard',\n\
         \x20 renderChunk(code) {{\n\
         \x20   if (code.includes('_missingExportShim')) scShimReferenced = true;\n\
         \x20   return null;\n\
         \x20 }},\n\
         \x20 generateBundle() {{\n\
         \x20   if (!scShimReferenced || scMissingExports.size === 0) return;\n\
         \x20   const groups = [...scMissingExports.entries()].map(\n\
         \x20     ([exporter, names]) => `  ${{exporter}}\\n    ` + [...names].join(', '),\n\
         \x20   );\n\
         \x20   this.error(\n\
         \x20     'Missing exports were shimmed and then used, so this bundle would throw at runtime.\\n' +\n\
         \x20     'Every name below is imported by the build but not exported by the module named above it:\\n\\n' +\n\
         \x20     groups.join('\\n'),\n\
         \x20   );\n\
         \x20 }},\n\
         }};\n\
         \n\
         {extra_package_fallback_block}\
         export default defineConfig({{\n\
         \x20 // root = user repo, NOT the scratch dir. Putting source\n\
         \x20 // files under `root` is load-bearing for\n\
         \x20 // `@vanilla-extract/compiler`: when it spins up its own\n\
         \x20 // Vite resolver per `.css.ts` file, in-root sources get a\n\
         \x20 // regular module ID, but outside-root sources come back\n\
         \x20 // as `/@fs/<abs>` URLs that the compiler then re-joins\n\
         \x20 // with viteRoot, producing malformed module IDs like\n\
         \x20 // `/@fs/<scratchRoot><abs>` (issue #43). The scratch's\n\
         \x20 // own files (bundle-entry, vite.config.mjs, dist/) live\n\
         \x20 // INSIDE the repo at <repo>/.statecraft-ci-build/<slug>/\n\
         \x20 // (CI) or <repo>/.statecraft-live-build/<slug>/ (daemon)\n\
         \x20 // so they're also under `root` without us doing anything.\n\
         \x20 root: {repo_root_str:?},\n\
         \x20 // Relative base so the entry's worker/chunk URLs are emitted\n\
         \x20 // relative to import.meta.url (e.g. `new URL('assets/x.js',\n\
         \x20 // import.meta.url)`), which resolves correctly when the bundle\n\
         \x20 // is served under a path-prefixed URL\n\
         \x20 // (/api/ds-assets/<id>/<hash>/bundle.js). With the default base\n\
         \x20 // '/', a worker URL becomes '/assets/...' — absolute from the\n\
         \x20 // origin root — and 404s under the prefixed route. Inert for\n\
         \x20 // single-file design systems (they emit no asset URLs).\n\
         \x20 base: './',\n\
         \x20 // `root` is the user's repo, so vite would otherwise copy their\n\
         \x20 // whole `public/` tree into our dist/ (see `copyPublicDir`\n\
         \x20 // below) — and\n\
         \x20 // `collect_bundle_assets` walks all of dist/, so every one of\n\
         \x20 // those files is uploaded, counted against the size and asset\n\
         \x20 // caps, and makes `is_multi_asset()` true. TeyvatGuide failed\n\
         \x20 // at 106.4 MB against a 40 MB cap with 646 kB of code: 8,735\n\
         \x20 // copied files, 64 MB of them game icons (issue #259).\n\
         \x20 //\n\
         \x20 // Nothing could ever have used them. A public asset is\n\
         \x20 // referenced by absolute path (`/icon/foo.png`), which is an\n\
         \x20 // opaque string literal `base` does not rewrite, and it\n\
         \x20 // resolves against the frame document rather than the\n\
         \x20 // /api/ds-assets/ base the file was uploaded under. Only\n\
         \x20 // bundle.js and bundle.css are ever turned into URLs. A design\n\
         \x20 // system references an image through the manifest's `assets:`\n\
         \x20 // block, which takes a full URL and bypasses the bundle.\n\
         \x20 //\n\
         \x20 // `publicDir` itself stays on, so vite can still resolve a\n\
         \x20 // stylesheet that imports a public file by its absolute path,\n\
         \x20 // such as `/fonts/fonts.css`. Turning it off makes that\n\
         \x20 // import fail the build with ENOENT.\n\
         \x20 plugins: [\n\
         \x20   scMissingExportGuard,\n\
         {extra_package_fallback_line}\
         {unocss_plugin_line}\
         {css_engine_plugin_lines}\
         {framework_plugin_line}\
         {extra_plugins_line}\
         \x20   tsconfigPaths({tsconfig_paths_arg}),\n\
         {tailwind_plugin_line}\
         \x20 ],\n\
         {resolve_block}\
         {css_block}\
         \x20 // Engineer-supplied `--define KEY=VALUE` entries follow\n\
         \x20 // (Affine's `BUILD_CONFIG`, version stamps, etc.).\n\
         \x20 define: {{\n\
         \x20   'process.env.NODE_ENV': '\"production\"',\n\
         {user_defines}\
         \x20 }},\n\
         \x20 // Web Workers spawned by DS components (e.g. a Shiki/Monaco code\n\
         \x20 // block) are emitted as ES-module chunks so they can code-split\n\
         \x20 // (lazy-load grammars/languages on demand). The default IIFE\n\
         \x20 // worker format cannot code-split and hard-fails the build. The\n\
         \x20 // emitted chunks are served under /api/ds-assets/<id>/<hash>/.\n\
         \x20 // NOTE: module workers do NOT inherit the iframe importmap, so a\n\
         \x20 // worker that bare-imports a peer (react/vue) is unsupported; a\n\
         \x20 // self-contained worker (relative imports only, e.g. Shiki) works.\n\
         \x20 worker: {{\n\
         \x20   format: 'es',\n\
         \x20   rollupOptions: {{\n\
         \x20     output: {{\n\
         \x20       entryFileNames: 'assets/[name]-[hash].js',\n\
         \x20       chunkFileNames: 'assets/[name]-[hash].js',\n\
         \x20     }},\n\
         \x20   }},\n\
         \x20 }},\n\
         \x20 build: {{\n\
         \x20   lib: {{\n\
         \x20     entry: resolve(__dirname, '{entry_filename}'),\n\
         \x20     formats: ['es'],\n\
         \x20     fileName: () => 'bundle.js',\n\
         \x20     // Vite lib mode names the CSS file after `package.json`'s\n\
         \x20     // `name`, and hard-errors when neither that nor this option\n\
         \x20     // is set: `Name in package.json is required if option\n\
         \x20     // \"build.lib.cssFileName\" is not provided`. `root` is the\n\
         \x20     // user's repo, so it reads THEIR package.json — and a private\n\
         \x20     // app has no reason to carry a name (shadcn-nuxt-starter\n\
         \x20     // doesn't). Naming it ourselves also keeps the emitted CSS\n\
         \x20     // path stable across every repo, which the uploader wants.\n\
         \x20     cssFileName: 'bundle',\n\
         \x20   }},\n\
         \x20   // Set by `run_vite_build` only for `--build-only --emit-bundle`,\n\
         \x20   // so the render harness can map a module-evaluation throw back\n\
         \x20   // to the repo's own source (#257). Never set for a publish.\n\
         \x20   sourcemap: process.env.STATECRAFT_EMIT_SOURCEMAP === '1',\n\
         \x20   cssCodeSplit: false,\n\
         \x20   outDir: resolve(__dirname, 'dist'),\n\
         \x20   emptyOutDir: true,\n\
         \x20   copyPublicDir: false,\n\
         \x20   // Every specifier in `external` below resolves, at render time,\n\
         \x20   // through the iframe importmap to a browser ES module. That is\n\
         \x20   // true by construction: an external is either a baseline peer\n\
         \x20   // (REACT_IDENTITY_EXTERNALS / VUE_IDENTITY_EXTERNALS, which\n\
         \x20   // `scripts/check-peer-parity.ts` set-compares against the\n\
         \x20   // importmap's own list in `hostPeers.ts`) or a design system's\n\
         \x20   // `peers:` entry, which the YAML schema constrains to an esm.sh\n\
         \x20   // URL. @rollup/plugin-commonjs assumes the OPPOSITE by default:\n\
         \x20   // `esmExternals` is `false`, meaning \"all external dependencies\n\
         \x20   // are CommonJS\", so it renders a CJS dependency's\n\
         \x20   // `require('vue')` as `import require$$0 from 'vue'`. Our `vue`\n\
         \x20   // pin is Vue's own browser ESM build, served by esm.sh as a lone\n\
         \x20   // `export * from` line — and `export *` never carries `default`\n\
         \x20   // — so that bundle dies at load with \"The requested module 'vue'\n\
         \x20   // does not provide an export named 'default'\" (issue #262, found\n\
         \x20   // on naive-ui-admin: vue-draggable-next ships CJS and naive-ui's\n\
         \x20   // own dist/index.js is a UMD wrapper, both requiring vue).\n\
         \x20   //\n\
         \x20   // `vue` is not the only such pin — `public/canvas-shims/\n\
         \x20   // next-navigation.js` has no default export either, so the same\n\
         \x20   // bug sits unhit on the React side. Saying `esmExternals: true`\n\
         \x20   // once fixes both and states something true about every build.\n\
         \x20   // `requireReturnsDefault` is deliberately left at its default:\n\
         \x20   // rollup then emits a namespace import plus `getAugmentedNamespace`,\n\
         \x20   // which is correct whether or not the external has a default.\n\
         \x20   //\n\
         \x20   // The rollup `output.interop` option is NOT the lever here. It\n\
         \x20   // was tried twice and does nothing either time: rollup applies\n\
         \x20   // it only to cjs/amd/umd output, and `build.lib.formats` above\n\
         \x20   // is ['es'].\n\
         \x20   //\n\
         \x20   // Vite merges this object with its own defaults recursively, so\n\
         \x20   // the extensions default it ships survives our naming one key\n\
         \x20   // here. `include` we have to name, because its default is\n\
         \x20   // wrong for the shape we build.\n\
         \x20   //\n\
         \x20   // That default is `[/node_modules/]`, which reads as \"third-party\n\
         \x20   // code may be CommonJS; the repo's own is not\". A monorepo\n\
         \x20   // design system reaches its siblings through workspace symlinks,\n\
         \x20   // and rollup resolves a symlink to its real path — so a sibling\n\
         \x20   // arrives as `<repo>/packages/<name>/...`, matches nothing, and\n\
         \x20   // is parsed as ESM. A package that ships CommonJS inside a\n\
         \x20   // directory its own package.json advertises as ESM then yields\n\
         \x20   // ZERO exports, silently: the build is green, the bundle\n\
         \x20   // uploads, and the components render blank or throw at mount\n\
         \x20   // (issue #286, found on @rocket.chat/fuselage, where three\n\
         \x20   // siblings did this at once).\n\
         \x20   //\n\
         \x20   // Widening `include` rather than setting `preserveSymlinks`:\n\
         \x20   // preserveSymlinks changes resolution for the whole graph and\n\
         \x20   // would seat duplicate copies of any package reached both ways,\n\
         \x20   // which is a much larger claim than \"our repo may contain CJS\".\n\
         \x20   // The plugin still only transforms modules that actually parse\n\
         \x20   // as CommonJS, so widening the net costs analysis, not\n\
         \x20   // correctness.\n\
         \x20   commonjsOptions: {{\n\
         \x20     esmExternals: true,\n\
         \x20     include: [/node_modules/, {repo_root_include}],\n\
         \x20   }},\n\
         \x20   rollupOptions: {{\n\
         \x20     external: [{externals_js}],\n\
         \x20     // See the guard plugin above. Without this, rollup throws on the\n\
         \x20     // first missing named export and the other N-1 stay invisible.\n\
         \x20     shimMissingExports: true,\n\
         \x20     onLog(level, log, handler) {{\n\
         \x20       // An ambiguous star re-export. Per the ESM spec a name two\n\
         \x20       // `export *` lines both carry is EXCLUDED, so it vanishes —\n\
         \x20       // `export * from '<ui-lib>'` beside `export * from\n\
         \x20       // './local-components'` silently drops the wrapper the author\n\
         \x20       // wanted (issue #261). Rollup says so, and only as a warning:\n\
         \x20       // the build then fails a line later with a missing export that\n\
         \x20       // names the re-exporting module rather than the collision. The\n\
         \x20       // external variant is worse — rollup cannot read an external\n\
         \x20       // package's exports, so it GUESSES one and the build is green\n\
         \x20       // with the wrong module winning. Unlike the SHIMMED_EXPORT arm\n\
         \x20       // below, this one does NOT return: it observes and falls\n\
         \x20       // through, because rollup's own warning is worth printing.\n\
         \x20       if (log && (log.code === 'NAMESPACE_CONFLICT' || log.code === 'AMBIGUOUS_EXTERNAL_NAMESPACES')) {{\n\
         \x20         if (scConflictCount < SC_MARKER_CAP) {{\n\
         \x20           scConflictCount += 1;\n\
         \x20           const sources = (log.ids || []).join(' | ');\n\
         \x20           process.stderr.write('SC_NAMESPACE_CONFLICT\\t' + (log.reexporter || '<unknown>') + '\\t' + log.binding + '\\t' + sources + '\\n');\n\
         \x20         }}\n\
         \x20       }}\n\
         \x20       if (log && log.code === 'SHIMMED_EXPORT') {{\n\
         \x20         const exporter = log.exporter || '<unknown>';\n\
         \x20         if (!scMissingExports.has(exporter)) scMissingExports.set(exporter, new Set());\n\
         \x20         scMissingExports.get(exporter).add(log.binding);\n\
         \x20         if (scMarkerCount < SC_MARKER_CAP) {{\n\
         \x20           scMarkerCount += 1;\n\
         \x20           process.stderr.write('SC_MISSING_EXPORT\\t' + exporter + '\\t' + log.binding + '\\n');\n\
         \x20         }} else if (scMarkerCount === SC_MARKER_CAP) {{\n\
         \x20           scMarkerCount += 1;\n\
         \x20           process.stderr.write('SC_MISSING_EXPORT_TRUNCATED\\n');\n\
         \x20         }}\n\
         \x20         return;\n\
         \x20       }}\n\
         \x20       // Everything else MUST go to the default handler: vite promotes\n\
         \x20       // UNRESOLVED_IMPORT to a throw in there, and swallowing it would\n\
         \x20       // turn a missing dependency into a silently broken bundle.\n\
         \x20       handler(level, log);\n\
         \x20     }},\n\
         \x20     output: {{\n\
         \x20       // CSS stays the single predictable bundle.css the resolver\n\
         \x20       // injects; every other emitted asset + code-split chunk goes\n\
         \x20       // under assets/ with a content hash. inlineDynamicImports is\n\
         \x20       // intentionally NOT set: a DS with no dynamic import / worker\n\
         \x20       // still emits exactly one bundle.js (+bundle.css), so this is\n\
         \x20       // a no-op for single-file design systems; a DS that does split\n\
         \x20       // (lazy import / worker) now emits resolvable assets/ chunks.\n\
         \x20       assetFileNames: (info) =>\n\
         \x20         (info.name && info.name.endsWith('.css')) ? 'bundle.css' : 'assets/[name]-[hash][extname]',\n\
         \x20       chunkFileNames: 'assets/[name]-[hash].js',\n\
         \x20     }},\n\
         \x20   }},\n\
         \x20 }},\n\
         }});\n"
    )
}

#[cfg(test)]
mod tests;
