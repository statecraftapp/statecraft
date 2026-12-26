//! Legacy Vite build path (`build_legacy_bundle`), synthetic entry and
//! Vite config generation, and Tailwind/PostCSS/CSS-url-rewriting helpers.

use super::*;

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




/// Whether any globals file already contains the Tailwind entry directive
/// (`@tailwind utilities` for v3, `@import "tailwindcss"` for v4).
/// When false (e.g. monorepo package globals with tokens only), the caller
/// injects the directive so utility classes are emitted.
pub(super) fn globals_contain_tw_directives(globals_css: &[PathBuf], mode: TailwindMode) -> bool {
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


/// Generate ESM `postcss.config.js` combining CSS-in-JS engine plugins (emitted
/// first, as Panda recommends) and Tailwind v3 when active.
///
/// Uses explicit `import`s and an array of invoked plugin factories rather than
/// object-shape config so postcss-load-config does not pass uninvoked default
/// exports (e.g. `@pandacss/postcss`) directly to PostCSS.
pub(super) fn synthesise_postcss_config_combined(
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

/// Preflight: run `npm view pkg@range version` for each scratch devDep pin
/// before `npm install`, failing fast if any range matches zero published versions.
pub(super) fn assert_devdep_ranges_resolvable<'a, I>(
    pins: I,
    // `build.extraPackages` names: remediation points at the user's manifest.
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


/// Locate the repo's own JS/MJS/CJS PostCSS config at `repo_root`.
/// Needed because Next.js accepts string plugin names in `plugins: [...]`,
/// which Vite's `postcss-load-config` rejects.
pub(super) fn find_repo_postcss_config(repo_root: &Path) -> Option<PathBuf> {
    ["postcss.config.mjs", "postcss.config.js", "postcss.config.cjs"]
        .iter()
        .map(|name| repo_root.join(name))
        .find(|p| p.is_file())
}

/// Generate a scratch `postcss.config.js` that loads `repo_config`, resolves
/// plugins relative to the repo config's directory, normalises string/tuple/object
/// plugin entries into instances, and passes function exports through unchanged.
///
/// In Tailwind v4 mode, strips `@tailwindcss/postcss`/`tailwindcss` because
/// `@tailwindcss/vite` already compiles Tailwind with the utility safelist.
pub(super) fn synthesise_repo_postcss_wrapper(repo_config: &Path, tailwind_mode: TailwindMode) -> String {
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

pub(super) const repoConfig = {path:?};
pub(super) const require = createRequire(repoConfig);
pub(super) const mod = await import(pathToFileURL(repoConfig).href);
pub(super) const config = mod.default ?? mod;
pub(super) const skipped = new Set({skipped});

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
pub(super) fn postcss_plugin_ident(pkg: &str) -> String {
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

/// Wrapper Tailwind v3 config written alongside `postcss.config.js` when
/// `tailwind.build.content` is non-empty.
pub(super) const TAILWIND_V3_WRAPPER_FILENAME: &str = "_statecraft_tailwind.config.ts";

/// Generate a Tailwind v3 wrapper config that includes `user_tailwind_config`
/// as a preset (preserving its `content:` via preset merging) and appends
/// `content_globs` plus the canvas utility safelist. Written as `.ts` so
/// Tailwind v3.4+'s built-in jiti loader handles TS user configs.
pub(super) fn synthesise_tailwind_v3_wrapper_config(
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

pub(super) fn write_tailwind_v3_wrapper(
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


/// Detect Tailwind's preflight reset (`box-sizing: border-box`) in built CSS
/// (v3 and v4), confirming Tailwind processed the entry.
pub(super) fn css_has_tailwind_preflight(css: &[u8]) -> bool {
    let text = match std::str::from_utf8(css) {
        Ok(t) => t,
        Err(_) => return false,
    };
    // Tolerate the optional space minifiers may or may not keep.
    text.contains("box-sizing:border-box") || text.contains("box-sizing: border-box")
}

/// Detect an unexpanded Tailwind entry directive in built CSS. Paired with
/// [`css_has_tailwind_preflight`] because duplicate `@tailwind` rules from
/// inlined v3 globals can survive a valid build.
pub(super) fn css_has_unprocessed_tailwind_directive(css: &[u8], mode: TailwindMode) -> bool {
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

/// Tailwind input-only at-rules that never appear in valid expanded CSS.
/// Used by the unconditional post-build guard to catch repos with no
/// `tailwind:` block shipping raw Tailwind directives.
pub(super) const TAILWIND_INPUT_DIRECTIVES: &[&str] =
    &["@tailwind", "@apply", "@theme", "@utility", "@custom-variant"];

/// Best-effort harvest of theme colour token names from `globals_css` for
/// safelisting semantic palette utilities. Unreadable files are ignored.
pub(super) fn harvest_theme_colors(globals_css: &[PathBuf]) -> Vec<String> {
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

pub(super) fn synthesise_index_css_inner(
    repo_root: &Path,
    scratch: &Path,
    globals_css: &[PathBuf],
    components_dirs: &[PathBuf],
    tailwind_mode: TailwindMode,
) -> String {
    let mut out = String::new();
    match tailwind_mode {
        TailwindMode::V4 => {
            // Inject `@import "tailwindcss";` first if no globals file has it
            // (e.g. monorepo package globals with tokens only) so utilities
            // generate and user `@theme`/`@layer` blocks extend them.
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
            // Emit `@tailwind` directives defensively, then inline globals (cannot
            // `@import` after `@tailwind` in CSS), rebasing relative URLs from the
            // original file location into the scratch directory.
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

/// Render `--define` entries as the indented body of a Vite `define:` block.
///
/// Vite passes define values to esbuild as raw JS source strings, so each
/// manifest value is JS-quoted here (e.g. `"1.0.0"` -> `"\"1.0.0\""`,
/// `globalThis.foo` -> `"globalThis.foo"`). Returns empty when `defines` is empty.
pub(super) fn render_user_defines(defines: &[(String, String)]) -> String {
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
pub(super) fn pathdiff_from(from_dir: &Path, to: &Path) -> PathBuf {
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

pub(super) async fn run_vite_build(
    repo_root: &Path,
    install_cwd: &Path,
    scratch: &Path,
    // Needed only so a missing-export report can name an inline shim by the
    // alias the author wrote (`#imports`) rather than by our scratch filename.
    aliases: &[BundleAlias],
    // `build.extraPackages` names so error classification distinguishes missing
    // repo deps from scratch-installed extra packages.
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
    let workspace = crate::importer::workspace::find_workspace_root(repo_root);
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
    // Add pnpm's hoisted transitives (`<install_cwd>/node_modules/.pnpm/node_modules`)
    // to `NODE_PATH`. Standalone pnpm builds get this via Node's entry-script
    // walk-up from `<repo>/node_modules/.bin/vite`, whereas running the scratch's
    // Vite skips the repo's hoist layer (needed by eval-based plugins like
    // Macaron/vanilla-extract). Harmlessly ignored on npm installs.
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
    // Wall-clock cap on the vite build (prevents hanging indefinitely if a child
    // OOMs mid-bundle and leaves its pipe open).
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
            // Fallback: surface a wider excerpt (or raw tail) inline so `_status.md`
            // is self-sufficient when no classifier pattern matched.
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

    // Surface Rollup namespace-conflict warnings on green builds (otherwise
    // an ambiguous star re-export silently drops the symbol).
    Ok(build_errors::namespace_conflict_warning(&log)
        .into_iter()
        .collect())
}

pub(super) async fn build_legacy_bundle(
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
        spec.vue_version.as_deref().unwrap_or(default_vue_version()),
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

    // Install priority: (1) `skip_install` trusts existing node_modules;
    // (2) `install_command` runs verbatim from `install_cwd`; (3) default runs
    // the declared package manager at `install_cwd`. When `--workspace-build-cmd`
    // is set without `--skip-install`/`--install-command`, force a fresh install
    // because workspace-root `node_modules` doesn't guarantee subpackage bins exist.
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

    // Fail fast when Tailwind mode is active but Tailwind didn't actually run:
    // 1. Empty CSS (we inject entry directives, so even zero matches emit preflight).
    // 2. Non-empty CSS with no preflight and a surviving raw entry directive
    //    (e.g. only inlined plain token CSS survived because PostCSS/Vite missed
    //    the scratch config).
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

    // Unconditional guard against raw Tailwind directives (e.g. `@theme`, `@apply`,
    // `@utility`) surviving in built CSS when no `tailwind:` block is configured.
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

    // Verify the built bundle evaluates cleanly via the embedded parser shared
    // with `services/journey-worker/src/dsImport/freeIdentifiers.ts` (built via
    // `npm run build:bundle-load-check`). Walks the full `dist/` chunk graph
    // already on disk and handles minified/annotated output.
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
            // Log one summary line per build at INFO so load-check verdicts are visible in daemon logs.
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
        // Infra errors never fail an otherwise successful build, but emit a warning.
        crate::bundle_load_check::Outcome::InfraError { reason } => {
            vec![crate::bundle_load_check::scan_unavailable_warning(&reason)]
        }
    };

    // Non-fatal post-build artifact warnings (CSS, skipped public/, external
    // default imports, Rollup dropped names, ignored install registries).
    let mut warnings = scan_css_warnings(
        &js_bytes,
        css_bytes.as_deref(),
        spec.runtime_style_cache || spec.css_engine.map(|e| e.runtime).unwrap_or(false),
    );

    if let Some(w) = scan_skipped_public_dir(spec.repo_root) {
        warnings.push(w);
    }

    // Catches hand-written default imports of external peers that have no default export.
    if let Some(w) = scan_external_default_imports(&js_bytes, spec.user_peers) {
        warnings.push(w);
    }

    warnings.extend(load_check_warnings);
    warnings.extend(build_warnings);
    warnings.extend(install_warnings);

    // Collect the full dist/ tree for multi-asset upload (entry + CSS + lazy/worker chunks).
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

/// Conventional globals CSS paths shown as CLI hint text only (never auto-selected).
pub const TAILWIND_GLOBALS_CSS_CONVENTIONS: &[&str] = &[
    "src/index.css",
    "src/styles/globals.css",
    "src/app/globals.css",
    "app/globals.css",
    "styles/globals.css",
];

/// Conventional `tailwind.config.*` paths shown as CLI hint text only.
pub const TAILWIND_CONFIG_CONVENTIONS: &[&str] = &[
    "tailwind.config.js",
    "tailwind.config.ts",
    "tailwind.config.mjs",
    "tailwind.config.cjs",
    "tailwind.config.mts",
    "tailwind.config.cts",
];

/// Collect existing conventional globals-CSS paths inside `repo_root` for CLI hints.
pub fn existing_tailwind_globals(repo_root: &Path) -> Vec<&'static str> {
    TAILWIND_GLOBALS_CSS_CONVENTIONS
        .iter()
        .copied()
        .filter(|rel| repo_root.join(rel).is_file())
        .collect()
}

/// Collect existing conventional `tailwind.config.*` paths inside `repo_root` for CLI hints.
pub fn existing_tailwind_config(repo_root: &Path) -> Vec<&'static str> {
    TAILWIND_CONFIG_CONVENTIONS
        .iter()
        .copied()
        .filter(|rel| repo_root.join(rel).is_file())
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub(super) fn write_local_scratch_files(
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
    // Sweep stale inline alias shims before writing the current set so removed
    // or reordered aliases don't linger in the scratch. Inline `pluginsSource`
    // below is also written to the scratch (nested under `install.installCwd`)
    // so bare imports walk `<installCwd>/node_modules` then repo root.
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
    // Active when UnoCSS is configured via `unocss.build:` or imported in
    // `build.pluginsSource:`; both routes need `virtual:uno.css` and the safelist.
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

    // Build scratch devDeps in a BTreeMap so JSON keys stay sorted for stable
    // toolchain-marker hashing. `sass-embedded` is included unconditionally for
    // both React and Vue so `.scss` / `<style lang="scss">` sources don't fail
    // on missing Sass.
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
            // Added unconditionally for Vue TSX/JSX components (`defineComponent`
            // + JSX `render()`, which `@vitejs/plugin-vue` does not handle).
            // Filters `/\.[jt]sx$/` so it is inert when no JSX is present;
            // 5.x peers `^5 || ^6 || ^7 || ^8` (covers Vite 7).
            dev_deps.insert("@vitejs/plugin-vue-jsx", "^5.1.6");
            // Exact pin to `vue_version` so `@vue/compiler-sfc` and its lockstep
            // siblings match the in-iframe runtime rather than floating.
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
        // Pin Tailwind v3 + autoprefixer + postcss in scratch devDeps so
        // `createRequire` resolves them even when scratch is outside the repo.
        dev_deps.insert("tailwindcss", "^3.4.0");
        dev_deps.insert("autoprefixer", "^10.4.0");
        dev_deps.insert("postcss", "^8.4.0");
    }
    if let Some(engine) = css_engine {
        for (pkg, version) in engine.npm_devdeps {
            dev_deps.insert(pkg, version);
        }
    }
    // Install `unocss` + declared `@unocss/preset-*` packages on demand.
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

    // PostCSS config: emitted for Tailwind v3 and/or CSS engine plugins (e.g. Panda).
    let engine_postcss: &[&str] = css_engine
        .map(|e| e.postcss_plugins)
        .unwrap_or(&[]);
    if matches!(tailwind_mode, TailwindMode::V3) || !engine_postcss.is_empty() {
        // Always wrap the user's v3 config as a preset so both `tailwind.build.content`
        // globs and the canvas utility safelist apply alongside the user's own `content:`.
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

/// In-memory snapshot of `package.json`, `index.css`, `vite.config.mjs`, and
/// (for Tailwind v3) `postcss.config.js` captured right after
/// `write_local_scratch_files`. Paired with [`verify_scratch_snapshot_or_rewrite`]
/// to detect and recover from external scratch mutation before `vite build`.
pub(super) struct ScratchSnapshot {
    package_json: Option<(PathBuf, String)>,
    index_css: Option<(PathBuf, String)>,
    vite_config: Option<(PathBuf, String)>,
    postcss_config: Option<(PathBuf, String)>,
}

pub(super) fn capture_scratch_snapshot(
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
pub(super) fn verify_scratch_snapshot_or_rewrite(snapshot: &ScratchSnapshot) {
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

#[allow(clippy::too_many_arguments)]
/// Synthesise a scratch module listing UnoCSS safelist classes as an exported
/// `const` array so UnoCSS's extractor scans them (unlike comments, a `const`
/// survives comment-stripping minifiers and is tree-shaken by Rollup after
/// extraction).
pub(super) fn synthesise_unocss_safelist_module(theme_colors: &[String], extra: &[String]) -> Option<String> {
    let entries = utility_surface::unocss_safelist_entries(theme_colors, extra);
    if entries.trim().is_empty() {
        return None;
    }
    Some(format!(
        "// Synthesised by statecraft. Do not edit; overwritten on every build.\n         //\n         // UnoCSS is JIT and scans this repo. A Statecraft state's source lives\n         // in Backend and is scanned by nothing, so a utility a designer types\n         // there emits no CSS and does nothing on the canvas. Listing the names\n         // here puts them in front of the extractor. Same problem, and the same\n         // answer, as the Tailwind safelist — see importer/utility_surface.rs.\n         export const STATECRAFT_SAFELIST = [\n{entries}\n];\n"
    ))
}

/// Synthesise the scratch bundle entry for local sources: prepends
/// `process-shim.js`, `index.css`, CSS-engine side-effect imports (rebasing
/// `./`/`../` paths from `repo_root`, passing virtual/bare/absolute specifiers
/// through verbatim), optional UnoCSS safelist, `installFrame`, `frameComponent`,
/// and re-exports from `entry_abs` / `entry_source`.
pub(super) fn synthesise_local_entry(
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
    // Deliver the UnoCSS safelist via a scanned `.tsx` module so it works for both
    // `unocss.build:` and author-supplied `build.pluginsSource:`. `.tsx` is required
    // because UnoCSS's default include pattern skips `.ts` files (including on Vue builds).
    if let Some(safelist) = unocss_safelist {
        let filename = "statecraft-safelist.tsx";
        fs::write(scratch.join(filename), safelist).map_err(|e| {
            ImportError::plain("Couldn't write statecraft-safelist.tsx", e.to_string())
        })?;
        out.push_str(&format!("import './{filename}';\n"));
    }
    out.push('\n');
    // Re-export the app-install hook as `installFrame` (plain `.ts`, never an
    // SFC). Emitted BEFORE the entry re-export so ESM evaluates its module body
    // ahead of any component module — allowing ambient setup (e.g.
    // `setActivePinia(createPinia())`) to run before components call stores at
    // module scope. Per-`app` plugins without an ambient form remain
    // unreachable at module eval time.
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

/// Rewrite `./` and `../` string literals in an inline scratch module so they
/// resolve from `scratch` rather than `repo_root`.
///
/// Uses `live_source::js_lex` so quotes inside comments or escaped strings
/// don't desync literal spans. Template literals are rewritten only when they
/// contain no `${...}` interpolation.
pub(super) fn rewrite_relative_specifiers(source: &str, scratch: &Path, repo_root: &Path) -> String {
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

/// Rebase relative `@import` and `url()` references in a CSS file about to be
/// inlined into `<scratch>/index.css` (v3 and no-Tailwind arms, where `@tailwind`
/// must precede rules so `@import "<abs>"` isn't available). Only the top-level
/// file needs this; files reached via a rewritten `@import` are resolved by
/// PostCSS relative to their own path.
pub(super) fn rebase_css_relative_urls(src: &str, css_path: &Path, scratch: &Path) -> String {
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
pub(super) struct CssReference {
    value_start: usize,
    value_end: usize,
    kind: CssRefKind,
}

/// Which syntactic form the reference came from. The two resolve differently
/// and conflating them rewrites a working stylesheet — see `needs_rebase`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CssRefKind {
    /// `url(…)`, anywhere.
    Url,
    /// A quoted `@import` specifier.
    Import,
}

/// Find the next `url(…)` or `@import <spec>` value. Deliberately lexical, like
/// everything else that reads a user's blob here: a CSS parser would be a much
/// larger dependency for three syntactic forms.
pub(super) fn next_css_reference(s: &str) -> Option<CssReference> {
    let url_at = find_url_token(s);
    let import_at = find_import_spec(s);
    match (url_at, import_at) {
        (Some(a), Some(b)) => Some(if a.value_start <= b.value_start { a } else { b }),
        (a, b) => a.or(b),
    }
}

/// `url(` … `)`, with the value's quotes counted as part of the value so the
/// rebaser can put them back exactly as written.
pub(super) fn find_url_token(s: &str) -> Option<CssReference> {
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
pub(super) fn css_value_close_paren(after_open: &str) -> Option<usize> {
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
pub(super) fn find_unescaped(s: &str, needle: char) -> Option<usize> {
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
pub(super) fn find_import_spec(s: &str) -> Option<CssReference> {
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
pub(super) fn rebase_one_css_reference(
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

/// True when a CSS reference is repo-relative and must be rebased.
///
/// Absolute paths, URLs (`http(s):`, `//`), `data:` URIs, and `#fragments` are
/// never rebased. Bare `url(fonts/x.woff2)` is always stylesheet-relative,
/// whereas bare `@import 'tailwindcss/base'` resolves from `node_modules`, so
/// `@import` is only rebased when explicitly `./` or `../`.
pub(super) fn needs_rebase(spec: &str, kind: CssRefKind) -> bool {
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
pub(super) fn normalise_abs_path(path: &Path) -> PathBuf {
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

/// Rebase a repo-relative import specifier (`./` or `../`) so it resolves from
/// the scratch dir instead of `repo_root`. Absolute paths (`/`), virtual
/// modules (`virtual:*`), and bare package specifiers pass through unchanged.
pub(super) fn resolve_engine_import_spec(scratch: &Path, repo_root: &Path, spec: &str) -> String {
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

/// True when `build.pluginsSource:` imports UnoCSS (`unocss`, `unocss/*`, or
/// `@unocss/*`). Strips comments and matches quoted specifiers rather than
/// doing a raw substring match, because a false positive injects
/// `virtual:uno.css` into the entry and breaks builds that don't load UnoCSS.
pub(super) fn plugins_source_imports_unocss(src: &str) -> bool {
    strip_js_comments(src)
        .split(['\'', '"', '`'])
        .skip(1)
        .step_by(2)
        .any(|spec| spec == "unocss" || spec.starts_with("unocss/") || spec.starts_with("@unocss/"))
}

/// Strip `//` line comments and `/* */` block comments, leaving quoted string
/// contents alone. Tracking quotes is what stops the `//` in a URL literal
/// eating the rest of its line.
pub(super) fn strip_js_comments(src: &str) -> String {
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

/// Compute side-effect imports prepended to the scratch bundle entry:
/// - `[engine_defaults] ++ [user_extras]` (or `[user_extras]` only when
///   `replace_defaults` is true).
/// - `virtual:uno.css` whenever `unocss_active` (whether wired via
///   `unocss.build:` or `build.pluginsSource:`), followed by
///   `unocss_build.globals_css` (independent of `replace_defaults`).
pub(super) fn compute_entry_imports(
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
pub(super) fn strip_module_ext(p: &Path) -> PathBuf {
    match p.extension().and_then(|e| e.to_str()) {
        Some("tsx" | "ts" | "jsx" | "js" | "mjs" | "cjs") => p.with_extension(""),
        _ => p.to_path_buf(),
    }
}

/// Walk up from `entry_abs` to `repo_root` (inclusive) for the closest
/// `tsconfig.json`. Used to scope `vite-tsconfig-paths` via `projects: [..]` so
/// unrelated monorepo tsconfigs don't fail resolution; returns `None` to fall
/// back to a repo-root scan.
pub(super) fn find_entry_tsconfig(entry_abs: &Path, repo_root: &Path) -> Option<PathBuf> {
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
pub(super) fn synthesise_vite_config_with_peers(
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
    // Anchor `commonjsOptions.include` at `repo_root` via RegExp rather than a
    // glob so path characters like parentheses ("Application Support") are literal.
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

    // Emit `resolve` (`alias` anchored to `repo_root`, plus additional `conditions`
    // merged with Vite's defaults).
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
    // For Vue builds, append `.vue` to Vite's default `resolve.extensions` so
    // extensionless SFC imports resolve (full default list restated since setting
    // `extensions` replaces it; `.vue` last so `.js`/`.ts` still win).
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

    // `css.postcss`: point Vite at the scratch dir whenever the scratch carries
    // a `postcss.config.js` (mirrors `write_local_scratch_files`). Because
    // `root` is set to the repo root, Vite's default upward search never sees
    // `<scratch>/postcss.config.js` and could pick up a stray root config
    // instead of our wrapper.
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
    // `css.preprocessorOptions.scss`: prepend `@use "<abs>" as *;` per
    // `scssShared` entry (preserving order; `@use` must precede any `@use` in
    // consumer files, whereas `@import` would fail under the modern Sass module
    // system). Both `loadPaths` and `includePaths` are emitted for backwards
    // compatibility (`sass-embedded` ignores the extra key under Vite 7).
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

    // Scope `vite-tsconfig-paths` to the entry's own tsconfig when found,
    // falling back to repo root otherwise. `ignoreConfigErrors: true` prevents
    // unrelated broken tsconfigs (e.g. extending ungenerated `.nuxt/` files)
    // from aborting the build. Note: Vite's built-in esbuild plugin still runs
    // `loadTsconfigJsonForFile` independently, so an entry tsconfig extending
    // an unbuilt workspace package still requires `--workspace-build-cmd`.
    let tsconfig_paths_arg = match find_entry_tsconfig(entry_abs, repo_root) {
        Some(tsconfig_path) => {
            let path_str = tsconfig_path.to_string_lossy().replace('\\', "/");
            format!("{{ projects: [{path_str:?}], ignoreConfigErrors: true }}")
        }
        None => format!("{{ root: {repo_root_str:?}, ignoreConfigErrors: true }}"),
    };
    // Fallback resolver for `extraPackages`: packages installed in the scratch
    // aren't visible to repo-owned files via upward `node_modules` resolution
    // (the scratch is a sibling, not an ancestor). Normal resolution runs first
    // and wins whenever it succeeds so existing repo deps keep their own
    // versions; only unresolved bare imports fall back to the scratch. Omitted
    // when `extraPackages` is empty so the generated config stays unchanged.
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
