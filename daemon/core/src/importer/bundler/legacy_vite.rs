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
pub(super) fn assert_devdep_ranges_resolvable<'a, I>(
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
pub(super) fn find_repo_postcss_config(repo_root: &Path) -> Option<PathBuf> {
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

/// Filename of the wrapper Tailwind config the bundler writes alongside
/// `postcss.config.js` when the manifest's `tailwind.build.content` array is
/// non-empty. Wraps the user's config as a preset + adds the
/// agent-supplied content globs. PostCSS then points at this wrapper
/// instead of the user's config directly. Only emitted in V3 mode;
/// V4 uses a Vite plugin (separate code path).
pub(super) const TAILWIND_V3_WRAPPER_FILENAME: &str = "_statecraft_tailwind.config.ts";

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


/// Detect Tailwind's preflight reset in built CSS output, the canonical
/// "Tailwind actually ran" signal. The base layer always emits the
/// universal `box-sizing: border-box` reset whenever the framework
/// processed the entry (even on a zero-match content scan), so its
/// presence rules out the "Tailwind never ran" failure regardless of
/// any leftover duplicate `@tailwind` directives the inlined globals
/// contributed. v3 and v4 preflight both carry this rule.
pub(super) fn css_has_tailwind_preflight(css: &[u8]) -> bool {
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

/// Tailwind input-only at-rules that a successful Tailwind run always
/// expands away. If any survive in the built CSS, Tailwind never ran on
/// that source. Unlike [`css_has_unprocessed_tailwind_directive`] (which
/// is entry-directive-only and paired with a preflight check to tolerate
/// duplicate `@tailwind`s from inlined globals), these never appear in
/// valid expanded output, so they're an unambiguous "directives shipped
/// raw" signal. The unconditional post-build guard uses them to catch
/// the #179 C1 case: a repo with no `tailwind:` block ships
/// `@theme`/`@utility`/`@apply`/… verbatim and renders silently unstyled.
pub(super) const TAILWIND_INPUT_DIRECTIVES: &[&str] =
    &["@tailwind", "@apply", "@theme", "@utility", "@custom-variant"];

/// Colour token names declared by the design system's own theme, used to
/// safelist `text-*` / `bg-*` / `border-*` for the DS's semantic palette.
///
/// Best-effort by design: a globals.css that `@import`s its theme from another
/// file yields nothing here, and that's an acceptable partial result: the
/// built-in palette in the surface still applies, and the repo scan still
/// catches whatever the DS's own components use. Reading the file is allowed
/// to fail silently for the same reason; a missing colour costs one utility,
/// not the build.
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
pub(super) fn synthesise_unocss_safelist_module(theme_colors: &[String], extra: &[String]) -> Option<String> {
    let entries = utility_surface::unocss_safelist_entries(theme_colors, extra);
    if entries.trim().is_empty() {
        return None;
    }
    Some(format!(
        "// Synthesised by statecraft. Do not edit; overwritten on every build.\n         //\n         // UnoCSS is JIT and scans this repo. A Statecraft state's source lives\n         // in Backend and is scanned by nothing, so a utility a designer types\n         // there emits no CSS and does nothing on the canvas. Listing the names\n         // here puts them in front of the extractor. Same problem, and the same\n         // answer, as the Tailwind safelist — see importer/utility_surface.rs.\n         export const STATECRAFT_SAFELIST = [\n{entries}\n];\n"
    ))
}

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
