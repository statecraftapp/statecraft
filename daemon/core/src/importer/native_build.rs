//! Build a design system with the repo's own bundler and bundler config.
//!
//! The built-in bundler in `bundler.rs` writes its own Vite config and never
//! reads the repo's. This module runs an embedded Node program, the build
//! driver (`services/build-driver/`), which loads the repo's own bundler and
//! config, keeps everything that decides how code compiles, and overrides only
//! the output: one ES module entry, one stylesheet, chunks under `assets/`,
//! and the shared packages under `peers/`.
//!
//! Files under `peers/` let a frame use the repo's own React. A frame's import
//! map points `react`, `react-dom/client` and the other entries the canvas
//! needs at those files, so react-live and the components share one React.
//!
//! The manifest's `build.bundler` chooses this path. `legacy`, or no value,
//! keeps the built-in bundler.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::bundler::{
    build_repo_write_warning, collect_bundle_assets, ensure_local_scratch_dir, install_phase, probe_node_version, stop_if_folder_needs_setup,
    resolve_install_cwd, scan_css_warnings, scan_external_default_imports, workspace_build_phase,
    BundleArtifacts, BundleAsset, LiveBundleSpec, RepoWriteProbe,
};
use super::{BuildWarning, ImportError};
use crate::process_registry::BuildProcessRegistry;

pub(super) const BUILD_DRIVER_BUNDLE: &str = include_str!("../build_driver_embedded/build_driver.mjs");

/// Prefix of the driver's result line on stdout.
const RESULT_PREFIX: &str = "STATECRAFT_BUILD_RESULT ";

const DRIVER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Bundlers the driver supports, plus the built-in bundler.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundlerChoice {
    /// The built-in bundler in `bundler.rs`.
    Legacy,
    Vite,
    Webpack,
    Rspack,
    Rsbuild,
    /// Next.js's own webpack config, from the repo's installed `next`.
    Nextjs,
    Rollup,
    Tsup,
    Tsdown,
    /// Nuxt's own client Vite config, from the repo's installed `nuxt`.
    Nuxt,
    /// The Vite config Astro gives its own tools, from the repo's installed `astro`.
    Astro,
}

impl BundlerChoice {
    /// Every bundler the build driver runs, in the order `design-system add`
    /// lists them. The built-in bundler is not one of them.
    pub const REPO_BUNDLERS: [BundlerChoice; 10] = [
        Self::Vite,
        Self::Webpack,
        Self::Rspack,
        Self::Rsbuild,
        Self::Nextjs,
        Self::Nuxt,
        Self::Rollup,
        Self::Tsup,
        Self::Tsdown,
        Self::Astro,
    ];

    /// Whether `build.bundlerConfig` must name the config file. webpack,
    /// Rspack, Rollup, tsup and tsdown find their config only from their
    /// command lines, and Statecraft does not guess the file name.
    pub fn needs_config_file(self) -> bool {
        matches!(
            self,
            Self::Webpack | Self::Rspack | Self::Rollup | Self::Tsup | Self::Tsdown
        )
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "legacy" | "builtin" => Some(Self::Legacy),
            "vite" => Some(Self::Vite),
            "webpack" => Some(Self::Webpack),
            "rspack" => Some(Self::Rspack),
            "rsbuild" => Some(Self::Rsbuild),
            "nextjs" => Some(Self::Nextjs),
            "rollup" => Some(Self::Rollup),
            "tsup" => Some(Self::Tsup),
            "tsdown" => Some(Self::Tsdown),
            "nuxt" => Some(Self::Nuxt),
            "astro" => Some(Self::Astro),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Vite => "vite",
            Self::Webpack => "webpack",
            Self::Rspack => "rspack",
            Self::Rsbuild => "rsbuild",
            Self::Nextjs => "nextjs",
            Self::Rollup => "rollup",
            Self::Tsup => "tsup",
            Self::Tsdown => "tsdown",
            Self::Nuxt => "nuxt",
            Self::Astro => "astro",
        }
    }

    /// Whether this is one of the repo's own bundlers, which also run the
    /// design system's dev server.
    pub fn is_repo_bundler(self) -> bool {
        matches!(
            self,
            Self::Vite
                | Self::Webpack
                | Self::Rspack
                | Self::Rsbuild
                | Self::Nextjs
                | Self::Rollup
                | Self::Tsup
                | Self::Tsdown
                | Self::Nuxt
                | Self::Astro
        )
    }
}

/// What the manifest says about the repo's own bundler. Paths are absolute.
#[derive(Debug, Clone)]
pub struct NativeBuildOptions {
    pub bundler: BundlerChoice,
    /// Directory to search for the bundler config.
    pub config_root: PathBuf,
    /// Bundler config file named by `build.bundlerConfig`.
    pub config_file: Option<PathBuf>,
    /// Which config to use when the file exports a list or an object of
    /// configurations (`build.bundlerConfigIndex`).
    pub config_index: Option<ConfigSelect>,
    /// Extra command-line arguments the config sees (`build.bundlerArgs`).
    pub bundler_args: Vec<String>,
    /// The tool that finds class names in frames (`build.classScanner`).
    pub class_scanner: Option<ClassScanner>,
    /// Global stylesheets for the entry to import (`build.styles`): absolute
    /// paths, or package specifiers.
    pub styles: Vec<PathBuf>,
    /// Plugin names to leave out (`build.pluginFilter.exclude`).
    pub plugin_exclude: Vec<String>,
    /// Heap limit for the dev server's Node process, in megabytes
    /// (`build.devServerMemoryMb`). `None` leaves Node's default.
    pub dev_server_memory_mb: Option<u64>,
}

/// `build.bundlerConfigIndex`: a position in a list export, or a key of an
/// object export such as electron-vite's `{ main, preload, renderer }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum ConfigSelect {
    Index(u32),
    Key(String),
}

/// `build.classScanner`: the tool that finds class names in frames. The repo
/// owner names it. Statecraft does not work it out from the stylesheets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassScanner {
    /// `tailwind4`, `tailwind3` or `none`.
    pub tool: String,
    /// The tool's config file, absolute. Needed for `tailwind3`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<String>,
}

/// One `aliases` entry for the driver. `path` is absolute.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DriverAlias {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InlineOrPath {
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
}

impl InlineOrPath {
    fn new(path: Option<&Path>, source: Option<&str>, language: Option<&str>) -> Option<Self> {
        if path.is_none() && source.is_none() {
            return None;
        }
        Some(Self {
            path: path.map(|p| p.to_string_lossy().into_owned()),
            source: source.map(str::to_string),
            language: language.map(str::to_string),
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DriverInput<'a> {
    repo_root: String,
    config_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    config_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    config_index: Option<ConfigSelect>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    bundler_args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    install_root: Option<String>,
    aliases: Vec<DriverAlias>,
    #[serde(skip_serializing_if = "Option::is_none")]
    class_scanner: Option<ClassScanner>,
    bundler: &'static str,
    scratch: String,
    /// Where webpack and Rspack keep their cache. Outside the repo for a live
    /// build, so the cache outlives the scratch.
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_dir: Option<String>,
    framework: &'static str,
    entry: InlineOrPath,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame: Option<InlineOrPath>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_install: Option<InlineOrPath>,
    styles: Vec<String>,
    externals: Vec<String>,
    fallback_externals: Vec<String>,
    defines: &'a [(String, String)],
    plugin_exclude: &'a [String],
    sourcemap: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DriverErrorBody {
    pub(super) title: String,
    pub(super) detail: String,
    #[serde(default)]
    pub(super) suggestion: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverSuccess {
    pub bundler: String,
    pub bundler_version: String,
    #[serde(default)]
    pub config_file: Option<String>,
    #[serde(default)]
    pub peers: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub styles: Vec<String>,
    #[serde(default)]
    pub dropped_plugins: Vec<String>,
    #[serde(default)]
    pub notes: Vec<String>,
    #[serde(default)]
    pub warnings: Vec<BuildWarning>,
    /// Names of the plugins from the user's config that the build ran.
    #[serde(default)]
    pub plugins: Vec<String>,
    /// Absolute paths in the repo that the build's own process wrote.
    #[serde(default)]
    pub repo_writes: Vec<PathBuf>,
}

/// What the driver reports with a failed build, besides the error.
#[derive(Debug, Default)]
pub(super) struct FailureExtras {
    /// Warnings the driver found before the build failed.
    pub(super) warnings: Vec<BuildWarning>,
    /// Names of the plugins from the user's config, when the driver read them.
    pub(super) plugins: Vec<String>,
}

#[derive(Debug)]
pub(super) enum DriverResult {
    Success(DriverSuccess),
    Failure(DriverErrorBody, FailureExtras),
}

/// Find the line the driver printed its result on.
pub(super) fn parse_result(stdout: &str) -> Option<DriverResult> {
    stdout
        .lines()
        .rev()
        .find_map(|l| l.strip_prefix(RESULT_PREFIX))
        .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
        .and_then(|v| {
            if v.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                serde_json::from_value(v).ok().map(DriverResult::Success)
            } else {
                let field = |name: &str| v.get(name).cloned().unwrap_or_default();
                let extras = FailureExtras {
                    warnings: serde_json::from_value(field("warnings")).unwrap_or_default(),
                    plugins: serde_json::from_value(field("plugins")).unwrap_or_default(),
                };
                serde_json::from_value(v.get("error")?.clone())
                    .ok()
                    .map(|e| DriverResult::Failure(e, extras))
            }
        })
}

/// Build with the repo's own bundler.
/// The driver's input for this design system. `scratch` is the folder the
/// driver writes generated files to.
pub(super) fn driver_input<'a>(
    spec: &'a LiveBundleSpec<'_>,
    opts: &'a NativeBuildOptions,
    scratch: &Path,
) -> DriverInput<'a> {
    // The repo's own React or Vue goes into the bundle, under `peers/`. The
    // canvas's copy is used only when the repo has no usable one, and then
    // the driver keeps these external. The driver keeps the canvas's Next.js
    // shims external itself.
    let externals = spec.user_peers.to_vec();
    let fallback_externals = super::bundler::default_externals(spec.framework, spec.user_peers);

    DriverInput {
        repo_root: spec.repo_root.to_string_lossy().into_owned(),
        config_root: opts.config_root.to_string_lossy().into_owned(),
        config_file: opts.config_file.as_ref().map(|p| p.to_string_lossy().into_owned()),
        config_index: opts.config_index.clone(),
        bundler_args: opts.bundler_args.clone(),
        install_root: resolve_install_cwd(spec.repo_root, spec.install.install_cwd.as_deref())
            .ok()
            .map(|p| p.to_string_lossy().into_owned()),
        aliases: spec
            .aliases
            .iter()
            .map(|a| match &a.target {
                super::bundler::AliasTarget::Path(p) => DriverAlias {
                    name: a.name.clone(),
                    // Repo-relative in the manifest.
                    path: Some(spec.repo_root.join(p).to_string_lossy().into_owned()),
                    source: None,
                },
                super::bundler::AliasTarget::Source(src) => DriverAlias {
                    name: a.name.clone(),
                    path: None,
                    source: Some(src.clone()),
                },
            })
            .collect(),
        class_scanner: opts.class_scanner.clone(),
        bundler: opts.bundler.as_str(),
        scratch: scratch.to_string_lossy().into_owned(),
        cache_dir: super::bundler::bundler_cache_dir(scratch).map(|p| p.to_string_lossy().into_owned()),
        framework: spec.framework.as_str(),
        entry: InlineOrPath::new(
            if spec.entry_source.is_some() { None } else { Some(spec.entry_abs.as_path()) },
            spec.entry_source.as_deref(),
            Some("ts"),
        )
        .expect("an entry path is always present"),
        frame: InlineOrPath::new(
            spec.frame_abs.as_deref(),
            spec.frame_source.as_deref(),
            spec.frame_language.as_deref(),
        ),
        frame_install: InlineOrPath::new(
            spec.frame_install_abs.as_deref(),
            spec.frame_install_source.as_deref(),
            Some("ts"),
        ),
        styles: opts.styles.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        externals,
        fallback_externals,
        defines: spec.defines,
        plugin_exclude: &opts.plugin_exclude,
        sourcemap: spec.sourcemap,
    }
}

pub async fn build(
    spec: &LiveBundleSpec<'_>,
    opts: &NativeBuildOptions,
    run_install_scripts: bool,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> Result<BundleArtifacts, ImportError> {
    let install_cwd = resolve_install_cwd(spec.repo_root, spec.install.install_cwd.as_deref())?;
    crate::node_manager::register_manifest_env(&install_cwd, &spec.install.env);
    crate::node_manager::register_manifest_node(&install_cwd, spec.install.node.as_ref());
    probe_node_version()?;
    stop_if_folder_needs_setup(spec, &install_cwd).await?;
    ensure_local_scratch_dir(&spec.scratch).map_err(|e| {
        ImportError::plain(
            "Could not create the build folder",
            format!("Failed to create `{}`: {e}", spec.scratch.display()),
        )
    })?;

    let mut warnings: Vec<BuildWarning> =
        install_phase(spec, &install_cwd, run_install_scripts, registry).await?;
    workspace_build_phase(spec, &install_cwd, registry).await?;

    let driver = crate::embedded_node::ensure_embedded_bundle("build-driver", BUILD_DRIVER_BUNDLE)
        .await
        .map_err(|e| ImportError::plain("Could not write the build driver", format!("{e:#}")))?;

    let input = driver_input(spec, opts, &spec.scratch);
    let input_path = spec.scratch.join("statecraft-build-input.json");
    fs::write(
        &input_path,
        serde_json::to_vec_pretty(&input).expect("driver input serialises"),
    )
    .map_err(|e| ImportError::plain("Could not write the build input", e.to_string()))?;

    let log_path = spec.scratch.join("build.log");
    let repo_writes = RepoWriteProbe::capture(spec.repo_root);
    let mut cmd = crate::node_manager::build_command("node", &install_cwd);
    cmd.arg(&driver).arg(&input_path).current_dir(&opts.config_root);
    let output = crate::process_registry::output_grouped_with_timeout(
        cmd,
        registry,
        Some(DRIVER_TIMEOUT),
    )
    .await
    .map_err(|e| {
        if e.kind() == std::io::ErrorKind::TimedOut {
            ImportError::plain(
                "Build timed out",
                format!("The build did not finish within {} minutes.", DRIVER_TIMEOUT.as_secs() / 60),
            )
        } else {
            ImportError::plain("Could not start the build", format!("Failed to run Node: {e}"))
        }
    })?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let _ = fs::write(
        &log_path,
        format!("=== stdout ===\n{stdout}\n=== stderr ===\n{stderr}"),
    );

    let success = match parse_result(&stdout) {
        Some(DriverResult::Success(body)) => body,
        Some(DriverResult::Failure(error, extras)) => {
            // The driver's own detail already says what it wrote. The build
            // log's warnings would bury it.
            let excerpt = if error.title == "Bundle output missing" {
                String::new()
            } else {
                super::bundler::error_excerpt(&stderr)
            };
            let detail = if excerpt.is_empty() || error.detail.contains(excerpt.trim()) {
                error.detail
            } else {
                format!("{}\n\n{excerpt}", error.detail)
            };
            // A missing file in one of the repo's own packages wins over the
            // driver's suggestion, which cannot tell "not installed" from
            // "installed but not built".
            let suggestion = unbuilt_workspace_package(&detail, &install_cwd, &opts.config_root)
                .map(|pkg| {
                    format!(
                        "The build needs a file from `{pkg}`, a package in this repo that has not been built. \
                         Set `install.workspaceBuildCommand` in statecraft.yaml to the command that builds the app's own packages, \
                         such as the repo's Turborepo, Nx or `pnpm --filter` build."
                    )
                })
                .or(error.suggestion);
            warnings.extend(extras.warnings);
            warnings.extend(build_repo_write_warning(&repo_writes, &extras.plugins));
            let suggestion = with_warnings(suggestion, &warnings);
            return Err(ImportError { command: None, title: error.title, detail, suggestion, log_path: Some(log_path) });
        }
        None => {
            warnings.extend(build_repo_write_warning(&repo_writes, &[]));
            return Err(ImportError {
                command: None,
                title: "Build failed".to_string(),
                detail: format!(
                    "The build driver exited with status {:?} and no result.\n\n{}",
                    output.status.code(),
                    super::bundler::error_excerpt(&format!("{stdout}\n{stderr}")),
                ),
                suggestion: with_warnings(None, &warnings),
                log_path: Some(log_path),
            })
        }
    };
    tracing::info!(
        "[native-build] built with {} {} (config {:?}); peers={:?}; styles={:?}; dropped plugins={:?}",
        success.bundler,
        success.bundler_version,
        success.config_file,
        success.peers.keys().collect::<Vec<_>>(),
        success.styles,
        success.dropped_plugins,
    );
    for note in &success.notes {
        tracing::info!("[native-build] {note}");
    }
    if !success.notes.is_empty() {
        use std::io::Write;
        if let Ok(mut f) = fs::OpenOptions::new().append(true).open(&log_path) {
            let _ = writeln!(f, "\n=== statecraft ===\n{}", success.notes.join("\n"));
        }
    }
    warnings.extend(success.warnings.iter().cloned());
    warnings.extend(build_repo_write_warning(&repo_writes, &success.plugins));

    let dist = spec.scratch.join("dist");
    let js_path = dist.join("bundle.js");
    let js_bytes = fs::read(&js_path).map_err(|e| ImportError {
        command: None,
        title: "Bundle output missing".to_string(),
        detail: format!("Expected {}: {e}", js_path.display()),
        suggestion: None,
        log_path: Some(log_path.clone()),
    })?;
    let css_bytes = match fs::read(dist.join("bundle.css")) {
        Ok(b) if !b.is_empty() => Some(b),
        _ => None,
    };

    let define_keys: Vec<String> = spec.defines.iter().map(|(k, _)| k.clone()).collect();
    let load_check_warnings =
        match crate::bundle_load_check::check_bundle(&js_path, &define_keys, spec.user_peers, spec.framework, None).await {
            crate::bundle_load_check::Outcome::Ok(mut report) => {
                crate::bundle_load_check::fill_node_import_sources(&mut report, &spec.scratch);
                crate::bundle_load_check::classify(&report, &log_path).map_err(|e| *e)?
            }
            crate::bundle_load_check::Outcome::InfraError { reason } => {
                vec![crate::bundle_load_check::scan_unavailable_warning(&reason)]
            }
        };
    // `no_stylesheet` from the driver already says the CSS may be injected from
    // JavaScript, so `css_empty`, which says components will be unstyled, would
    // contradict it.
    let css_from_js = warnings.iter().any(|w| w.code == "no_stylesheet");
    warnings.extend(scan_css_warnings(
        &js_bytes,
        css_bytes.as_deref(),
        spec.runtime_style_cache || css_from_js,
    ));
    if let Some(w) = scan_external_default_imports(&js_bytes, spec.user_peers) {
        warnings.push(w);
    }
    warnings.extend(load_check_warnings);

    let mut assets: Vec<BundleAsset> = Vec::new();
    collect_bundle_assets(&dist, &dist, &mut assets).map_err(|e| ImportError {
        command: None,
        title: "Could not read build output".to_string(),
        detail: format!("Failed to list {}: {e}", dist.display()),
        suggestion: None,
        log_path: Some(log_path.clone()),
    })?;

    Ok(BundleArtifacts {
        js_bytes,
        css_bytes,
        assets,
        entry_path: "bundle.js".to_string(),
        scratch_dir: spec.scratch.clone(),
        build_log: log_path,
        warnings,
        repo_writes: success.repo_writes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_success_line() {
        let out = "vite building...\n\nSTATECRAFT_BUILD_RESULT {\"ok\":true,\"bundler\":\"vite\",\"bundlerVersion\":\"8.4.2\",\"configFile\":null,\"peers\":{\"react\":\"peers/react.js\"},\"styles\":[],\"droppedPlugins\":[],\"warnings\":[{\"code\":\"x\",\"message\":\"y\"}]}\n";
        match parse_result(out) {
            Some(DriverResult::Success(body)) => {
                assert_eq!(body.bundler, "vite");
                assert_eq!(body.peers.get("react").map(String::as_str), Some("peers/react.js"));
                assert_eq!(body.warnings.len(), 1);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn reads_the_files_the_build_wrote_into_the_repo() {
        let out = "STATECRAFT_BUILD_RESULT {\"ok\":true,\"bundler\":\"vite\",\"bundlerVersion\":\"8.0.0\",\"repoWrites\":[\"/repo/apps/web-ele/dist.zip\"]}\n";
        match parse_result(out) {
            Some(DriverResult::Success(body)) => {
                assert_eq!(body.repo_writes, vec![PathBuf::from("/repo/apps/web-ele/dist.zip")]);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_a_failure_line() {
        let out = "STATECRAFT_BUILD_RESULT {\"ok\":false,\"error\":{\"title\":\"Vite is not installed\",\"detail\":\"d\"}}";
        match parse_result(out) {
            Some(DriverResult::Failure(error, extras)) => {
                assert_eq!(error.title, "Vite is not installed");
                assert!(extras.warnings.is_empty());
                assert!(extras.plugins.is_empty());
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_failed_build_keeps_its_warnings_under_the_error() {
        // LibreChat: the build failed while `workspace_build_not_run` named the fix.
        let out = "STATECRAFT_BUILD_RESULT {\"ok\":false,\"error\":{\"title\":\"Build failed\",\"detail\":\"d\"},\"warnings\":[{\"code\":\"own_runtime_missing\",\"message\":\"No React.\"}],\"plugins\":[\"vite:archiver\"]}";
        let Some(DriverResult::Failure(_, extras)) = parse_result(out) else { panic!("not a failure") };
        assert_eq!(extras.plugins, vec!["vite:archiver".to_string()]);
        let driver_warnings = extras.warnings;
        assert_eq!(driver_warnings.len(), 1);
        let install = BuildWarning::new(
            "workspace_build_not_run",
            "Statecraft did not run `pnpm -r run --if-present stub` in /repo, so that the folder stays unchanged.",
        );
        let shown = super::with_warnings(Some("Check the config.".into()), &[install, driver_warnings[0].clone()]).unwrap();
        assert!(shown.starts_with("Check the config.\n\nWarnings from this build:\n- Statecraft did not run `pnpm"), "{shown}");
        assert!(shown.ends_with("\n- No React."), "{shown}");
        assert_eq!(super::with_warnings(None, &[]), None);
        assert_eq!(super::with_warnings(Some("s".into()), &[]).as_deref(), Some("s"));
    }

    #[test]
    fn no_result_line_is_none() {
        assert!(parse_result("Error: boom\n").is_none());
    }

    #[test]
    fn bundler_choice_round_trips() {
        for s in ["legacy", "vite", "webpack", "rspack", "rsbuild", "nextjs", "rollup", "tsup", "tsdown", "nuxt", "astro"] {
            assert_eq!(BundlerChoice::parse(s).unwrap().as_str(), s);
        }
        assert_eq!(BundlerChoice::parse("builtin"), Some(BundlerChoice::Legacy));
        assert!(BundlerChoice::parse("parcel").is_none());
        assert!(BundlerChoice::parse("auto").is_none());
        for b in BundlerChoice::REPO_BUNDLERS {
            assert!(b.is_repo_bundler(), "{b:?}");
            assert_eq!(BundlerChoice::parse(b.as_str()), Some(b));
        }
    }
}

/// The suggestion for a failed build, with the build's warnings under it. A
/// warning can name the fix, such as `workspace_build_not_run`, which names
/// the command that builds the workspace's own packages.
pub(super) fn with_warnings(suggestion: Option<String>, warnings: &[BuildWarning]) -> Option<String> {
    if warnings.is_empty() {
        return suggestion;
    }
    let list = warnings.iter().map(|w| format!("- {}", w.message)).collect::<Vec<_>>().join("\n");
    let shown = format!("Warnings from this build:\n{list}");
    Some(match suggestion {
        Some(s) => format!("{s}\n\n{shown}"),
        None => shown,
    })
}

/// The name of a package in this repo that the error `text` needs a file from,
/// when that package has not been built. A package counts as the repo's own
/// when its folder, after following `node_modules` links, is inside the
/// install folder and not inside a `node_modules` folder. The text is read for
/// absolute paths with `node_modules/<package>/` in them, and for package
/// names in backticks, such as `@acme/loader/loader`.
pub(super) fn unbuilt_workspace_package(text: &str, install_cwd: &Path, config_root: &Path) -> Option<String> {
    let install = install_cwd.canonicalize().ok()?;
    let own_folder = |dir: &Path| -> bool {
        dir.canonicalize()
            .map(|real| real.starts_with(&install) && !real.components().any(|c| c.as_os_str() == "node_modules"))
            .unwrap_or(false)
    };
    let package_name = |rest: &str| -> Option<String> {
        let mut parts = rest.split('/');
        let first = parts.next()?;
        if first.is_empty() {
            return None;
        }
        if first.starts_with('@') {
            Some(format!("{first}/{}", parts.next()?))
        } else {
            Some(first.to_string())
        }
    };
    // Absolute paths through `node_modules`, to a file that does not exist.
    for token in text.split(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '`' | '(' | ')')) {
        let norm = token.replace('\\', "/");
        let Some(idx) = norm.rfind("/node_modules/") else { continue };
        if !Path::new(token).is_absolute() || Path::new(token).exists() {
            continue;
        }
        let Some(name) = package_name(&norm[idx + "/node_modules/".len()..]) else { continue };
        let dir = Path::new(&token[..idx]).join("node_modules").join(&name);
        if own_folder(&dir) {
            return Some(name);
        }
    }
    // Package names in backticks, such as Next's "uses `@acme/loader/loader`".
    for (i, chunk) in text.split('`').enumerate() {
        if i % 2 == 0 || chunk.starts_with('.') || chunk.starts_with('/') || chunk.contains(' ') {
            continue;
        }
        let Some(name) = package_name(chunk) else { continue };
        for base in [config_root, install_cwd] {
            let dir = base.join("node_modules").join(&name);
            if dir.exists() && own_folder(&dir) {
                return Some(name);
            }
        }
    }
    None
}

#[cfg(test)]
mod unbuilt_workspace_package_tests {
    use super::unbuilt_workspace_package;

    #[test]
    fn finds_a_linked_workspace_package_with_a_missing_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("packages/logger")).unwrap();
        std::fs::create_dir_all(root.join("apps/web/node_modules/@acme")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("packages/logger"), root.join("apps/web/node_modules/@acme/logger")).unwrap();
        #[cfg(windows)]
        junction::create(root.join("packages/logger"), root.join("apps/web/node_modules/@acme/logger")).unwrap();
        let missing = root.join("apps/web/node_modules/@acme/logger/dist/index.cjs");
        let text = format!("Cannot find module '{}'", missing.display());
        assert_eq!(unbuilt_workspace_package(&text, &root, &root.join("apps/web")), Some("@acme/logger".into()));
        let loader = "`turbopack.rules` in your Next config uses `@acme/logger/loader`, which is not installed.";
        assert_eq!(unbuilt_workspace_package(loader, &root, &root.join("apps/web")), Some("@acme/logger".into()));
    }

    #[test]
    fn ignores_packages_installed_from_the_registry() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("node_modules/left-pad")).unwrap();
        let text = format!("Cannot find module '{}/node_modules/left-pad/dist/x.js'", root.display());
        assert_eq!(unbuilt_workspace_package(&text, &root, &root), None);
    }
}
