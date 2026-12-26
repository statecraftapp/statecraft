//! Registry of CSS-in-JS engines wired into the scratch build toolchain.
//!
//! Selected via `cssEngine` in `statecraft.yaml` and resolved by the bundler per build.
//! Shapes: drop-in Vite plugin (`vanilla-extract`, Linaria/WyW, Pigment, Macaron),
//! React Babel plugin (`Compiled`, `StyleX`), or pre-build codegen + PostCSS (`Panda`).

use std::path::Path;

use crate::importer::bundler::Framework;

/// Frameworks supported by an engine's scratch wiring. Mismatches fail at
/// preflight.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameworkScope {
    React,
    Vue,
    Both,
}

impl FrameworkScope {
    pub fn permits(self, framework: Framework) -> bool {
        match (self, framework) {
            (FrameworkScope::Both, _) => true,
            (FrameworkScope::React, Framework::React) => true,
            (FrameworkScope::Vue, Framework::Vue) => true,
            _ => false,
        }
    }

    pub fn as_label(self) -> &'static str {
        match self {
            FrameworkScope::React => "React",
            FrameworkScope::Vue => "Vue",
            FrameworkScope::Both => "React or Vue",
        }
    }
}

/// Optional pre-build codegen step (e.g. Panda CSS). Runs from `install_cwd`
/// before `vite build` so generated files exist before Vite resolves imports.
#[derive(Debug, Clone, Copy)]
pub struct CodegenSpec {
    /// Executable name resolved from `install_cwd`'s `node_modules/.bin` (e.g. `"panda"`).
    pub binary: &'static str,
    /// Subcommand passed to the binary (e.g. `"codegen"`).
    pub subcommand: &'static str,
    /// Append `--config <abs-path>` from the sidecar config field (`requires_config_field`).
    pub pass_config_flag: bool,
}

/// Scratch wiring specification for a CSS-in-JS engine.
#[derive(Debug, Clone, Copy)]
pub struct CssEngineSpec {
    /// Stable kebab-case id used in the sidecar, CLI, and tray.
    pub id: &'static str,
    /// Display label for `_status.md` and the tray.
    pub display: &'static str,
    /// `(package, semver-range)` devDependencies added to the scratch `package.json`.
    pub npm_devdeps: &'static [(&'static str, &'static str)],
    /// Raw `import ...;` lines spliced into the top of `vite.config.mjs`.
    pub vite_imports: &'static [&'static str],
    /// Raw plugin entries spliced into `plugins: [ ... ]` (e.g. `"vanillaExtractPlugin()"`).
    pub vite_plugins: &'static [&'static str],
    /// Raw JS entries spliced into `@vitejs/plugin-react`'s `babel.plugins` array,
    /// either a quoted string or a `[name, options]` pair.
    pub react_babel_plugins: &'static [&'static str],
    /// Bare PostCSS plugin package names emitted in `postcss.config.js` (combined
    /// with Tailwind v3 plugins when both are active).
    pub postcss_plugins: &'static [&'static str],
    /// Side-effect import specifiers prepended to `bundle-entry.tsx` for plugins
    /// that expose a fixed virtual CSS module (e.g. `virtual:stylex.css`). Empty
    /// for self-discovery plugins, runtime engines, and Panda (which uses `cssEngineImports`).
    pub entry_imports: &'static [&'static str],
    /// True when styles are injected at runtime with no build-time CSS output,
    /// suppressing the 0 KB CSS warning.
    pub runtime: bool,
    /// Optional pre-`vite build` codegen step.
    pub codegen: Option<CodegenSpec>,
    /// Sidecar config field required to be non-empty when this engine is active
    /// (currently `"pandaConfig"`).
    pub requires_config_field: Option<&'static str>,
    /// Supported project frameworks (checked via `FrameworkScope::permits`).
    pub framework: FrameworkScope,
    /// Direct transitive packages required in `<install_cwd>/node_modules/` when
    /// an engine resolves Babel or CJS requires from the repo root.
    pub host_peer_deps: &'static [&'static str],
}

const VANILLA_EXTRACT: CssEngineSpec = CssEngineSpec {
    id: "vanilla-extract",
    display: "vanilla-extract",
    npm_devdeps: &[
        // v5+ pulls `@vanilla-extract/compiler@^0.7.0`, avoiding v4's bug that
        // re-joined outside-root `/@fs/<abs>` URLs with `viteRoot` on Linux.
        ("@vanilla-extract/vite-plugin", "^5.2.2"),
        ("@vanilla-extract/css", "^1.15.5"),
    ],
    vite_imports: &["import { vanillaExtractPlugin } from '@vanilla-extract/vite-plugin';"],
    vite_plugins: &["vanillaExtractPlugin()"],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: false,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::Both,
    host_peer_deps: &[],
};

const LINARIA: CssEngineSpec = CssEngineSpec {
    id: "linaria",
    display: "Linaria (wyw-in-js)",
    npm_devdeps: &[
        ("@wyw-in-js/vite", "^0.5.5"),
        ("@wyw-in-js/babel-preset", "^0.5.5"),
        ("@babel/preset-typescript", "^7.24.0"),
    ],
    vite_imports: &["import wyw from '@wyw-in-js/vite';"],
    // Include TS/JSX globs; the plugin default only matches .js/.ts.
    vite_plugins: &[
        "wyw({ include: ['**/*.{js,jsx,ts,tsx}'], babelOptions: { presets: ['@babel/preset-typescript'] } })",
    ],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: false,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::Both,
    host_peer_deps: &[],
};

const PIGMENT_CSS: CssEngineSpec = CssEngineSpec {
    id: "pigment-css",
    display: "Pigment CSS",
    npm_devdeps: &[("@pigment-css/vite-plugin", "^0.0.30")],
    vite_imports: &["import { pigment } from '@pigment-css/vite-plugin';"],
    vite_plugins: &["pigment({ transformLibraries: [] })"],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: false,
    codegen: None,
    requires_config_field: None,
    // Pigment ships `@pigment-css/vue-plugin` separately; React-only for now.
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const STYLEX: CssEngineSpec = CssEngineSpec {
    id: "stylex",
    display: "StyleX",
    npm_devdeps: &[
        ("@stylexjs/babel-plugin", "^0.10.1"),
        ("vite-plugin-stylex-dev", "^0.8.0"),
    ],
    vite_imports: &["import stylexPlugin from 'vite-plugin-stylex-dev';"],
    vite_plugins: &["stylexPlugin()"],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    // `vite-plugin-stylex-dev` aggregates emitted CSS into this fixed virtual
    // module; component barrels typically do not import it themselves.
    entry_imports: &["virtual:stylex.css"],
    runtime: false,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const COMPILED: CssEngineSpec = CssEngineSpec {
    id: "compiled",
    display: "Compiled",
    npm_devdeps: &[
        ("@compiled/babel-plugin", "^0.36.0"),
        ("@compiled/react", "^0.18.2"),
    ],
    // Compiled runs as a Babel plugin inside `@vitejs/plugin-react` rather than
    // a standalone Vite plugin.
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &["\"@compiled/babel-plugin\""],
    postcss_plugins: &[],
    // Rewrites `css()`/`styled.*` to `<CC>`/`<CS>` components that inject `<style>` at runtime.
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const MACARON: CssEngineSpec = CssEngineSpec {
    id: "macaron",
    display: "Macaron",
    npm_devdeps: &[
        ("@macaron-css/vite", "^1.0.0"),
        ("@macaron-css/core", "^1.5.2"),
    ],
    vite_imports: &["import { macaronVitePlugin } from '@macaron-css/vite';"],
    vite_plugins: &["macaronVitePlugin()"],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: false,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::Both,
    // Babel preset and `.css.ts` CJS lookups from the repo root find pnpm
    // transitives via `NODE_PATH` set in `run_vite_build`.
    host_peer_deps: &[],
};

const WINDI_CSS: CssEngineSpec = CssEngineSpec {
    id: "windi-css",
    display: "Windi CSS",
    npm_devdeps: &[
        ("vite-plugin-windicss", "^1.9.4"),
        ("windicss", "^3.5.6"),
    ],
    vite_imports: &["import WindiCSS from 'vite-plugin-windicss';"],
    vite_plugins: &["WindiCSS()"],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    // Fixed virtual module required for `vite-plugin-windicss` to emit utility CSS.
    entry_imports: &["virtual:windi.css"],
    runtime: false,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::Both,
    host_peer_deps: &[],
};

const KUMA_UI: CssEngineSpec = CssEngineSpec {
    id: "kuma-ui",
    display: "Kuma UI",
    npm_devdeps: &[
        ("@kuma-ui/vite", "^1.5.1"),
        ("@kuma-ui/core", "^1.6.4"),
    ],
    vite_imports: &["import KumaUI from '@kuma-ui/vite';"],
    vite_plugins: &["KumaUI()"],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    // Defaults to runtime style injection (0 KB CSS expected); projects using
    // opt-in static extraction supply the CSS path via `cssEngineImports`.
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

// Runtime CSS-in-JS engines inject `<style>` tags at render time, so they need no
// Vite/Babel plugin or scratch devDeps (the repo supplies the runtime and the bundle
// externalizes it via importmap). Registry entries exist for YAML validation, CLI
// selection, and suppressing the 0 KB CSS warning.

const EMOTION: CssEngineSpec = CssEngineSpec {
    id: "emotion",
    display: "Emotion",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const STYLED_COMPONENTS: CssEngineSpec = CssEngineSpec {
    id: "styled-components",
    display: "styled-components",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const STITCHES: CssEngineSpec = CssEngineSpec {
    id: "stitches",
    display: "Stitches",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const GOOBER: CssEngineSpec = CssEngineSpec {
    id: "goober",
    display: "Goober",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::Both,
    host_peer_deps: &[],
};

/// Flushes `<style data-aphrodite>` into `document.head` at render.
const APHRODITE: CssEngineSpec = CssEngineSpec {
    id: "aphrodite",
    display: "Aphrodite",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const JSS: CssEngineSpec = CssEngineSpec {
    id: "jss",
    display: "JSS",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const THEME_UI: CssEngineSpec = CssEngineSpec {
    id: "theme-ui",
    display: "Theme UI",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const FELA: CssEngineSpec = CssEngineSpec {
    id: "fela",
    display: "Fela",
    npm_devdeps: &[],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &[],
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

const PANDA: CssEngineSpec = CssEngineSpec {
    id: "panda",
    display: "Panda CSS",
    npm_devdeps: &[
        ("@pandacss/dev", "^1.11.1"),
        ("@pandacss/postcss", "^1.11.1"),
    ],
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &[],
    postcss_plugins: &["@pandacss/postcss"],
    // Panda's `@layer` CSS file lives at a user-defined path, so there is no
    // fixed default here; `cssEngineImports` supplies it explicitly.
    entry_imports: &[],
    runtime: false,
    codegen: Some(CodegenSpec {
        binary: "panda",
        subcommand: "codegen",
        pass_config_flag: true,
    }),
    requires_config_field: Some("pandaConfig"),
    framework: FrameworkScope::Both,
    host_peer_deps: &[],
};

/// All registered CSS engines in picker display order: compile-time engines
/// first, then hybrid, then runtime CSS-in-JS engines.
pub const ALL: &[&CssEngineSpec] = &[
    // Compile-time, plugin-wired.
    &VANILLA_EXTRACT,
    &LINARIA,
    &PIGMENT_CSS,
    &STYLEX,
    &COMPILED,
    &MACARON,
    &WINDI_CSS,
    &PANDA,
    // Compile/runtime hybrid (defaults to runtime mode).
    &KUMA_UI,
    // Pure-runtime CSS-in-JS (no plugin wiring).
    &EMOTION,
    &STYLED_COMPONENTS,
    &STITCHES,
    &GOOBER,
    &JSS,
    &THEME_UI,
    &FELA,
    &APHRODITE,
];

/// Stable engine ids in display order, derived from [`ALL`].
pub fn engine_ids() -> Vec<&'static str> {
    ALL.iter().map(|e| e.id).collect()
}

/// Look up a registered engine by its `cssEngine` sidecar string. Returns
/// `None` for `"none"`, empty strings, or unrecognised values.
pub fn lookup(id: &str) -> Option<&'static CssEngineSpec> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return None;
    }
    ALL.iter()
        .copied()
        .find(|spec| spec.id.eq_ignore_ascii_case(trimmed))
}

/// Normalise a user-supplied CSS-engine id (trimmed, lowercase). Returns
/// `Ok(None)` for `"none"` or empty, and `Err` for unknown ids.
pub fn normalise_id(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim().to_lowercase();
    if trimmed.is_empty() || trimmed == "none" {
        return Ok(None);
    }
    if !engine_ids().iter().any(|id| *id == trimmed.as_str()) {
        return Err(format!(
            "css engine `{trimmed}` is not supported — pick one of {} | none",
            engine_ids().join(" | "),
        ));
    }
    Ok(Some(trimmed))
}

/// Conventional repo-relative `panda.config.*` paths shown as hint text
/// (never used as a prompt default).
pub const PANDA_CONFIG_CONVENTIONS: &[&str] = &[
    "panda.config.ts",
    "panda.config.js",
    "panda.config.mjs",
    "panda.config.cjs",
];

/// Conventional `panda.config.*` paths that exist inside `repo_root` (hint text only).
pub fn existing_panda_config(repo_root: &Path) -> Vec<&'static str> {
    PANDA_CONFIG_CONVENTIONS
        .iter()
        .copied()
        .filter(|rel| repo_root.join(rel).is_file())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lookup_resolves_every_registered_id() {
        for id in engine_ids() {
            let spec = lookup(id).unwrap_or_else(|| panic!("missing spec for {id}"));
            assert_eq!(spec.id, id);
        }
    }

    #[test]
    fn lookup_is_case_insensitive_and_trim_aware() {
        assert!(lookup("  Vanilla-Extract  ").is_some());
        assert!(lookup("PANDA").is_some());
    }

    #[test]
    fn lookup_returns_none_for_unknown_and_none_literal() {
        assert!(lookup("").is_none());
        assert!(lookup("none").is_none());
        assert!(lookup("None").is_none());
        assert!(lookup("not-a-real-engine").is_none());
    }

    #[test]
    fn normalise_id_round_trips_known_engines() {
        for id in engine_ids() {
            let normalised = normalise_id(id).unwrap();
            assert_eq!(normalised.as_deref(), Some(id));
        }
    }

    #[test]
    fn normalise_id_collapses_none_and_empty_to_absent() {
        assert_eq!(normalise_id("").unwrap(), None);
        assert_eq!(normalise_id("none").unwrap(), None);
        assert_eq!(normalise_id("NONE").unwrap(), None);
        assert_eq!(normalise_id("  none  ").unwrap(), None);
    }

    #[test]
    fn normalise_id_rejects_typos() {
        let err = normalise_id("vanilla").unwrap_err();
        assert!(err.contains("vanilla-extract"));
    }

    #[test]
    fn panda_codegen_pass_config_flag_is_on() {
        let spec = lookup("panda").unwrap();
        let codegen = spec.codegen.expect("panda has codegen");
        assert!(codegen.pass_config_flag);
        assert_eq!(spec.requires_config_field, Some("pandaConfig"));
    }

    #[test]
    fn compiled_only_wires_through_react_babel() {
        let spec = lookup("compiled").unwrap();
        assert!(spec.vite_plugins.is_empty());
        assert_eq!(spec.react_babel_plugins.len(), 1);
        assert_eq!(spec.framework, FrameworkScope::React);
    }

    #[test]
    fn vue_project_excludes_react_only_engines() {
        for id in ["compiled", "pigment-css", "stylex"] {
            let spec = lookup(id).unwrap();
            assert!(!spec.framework.permits(Framework::Vue), "engine={id}");
            assert!(spec.framework.permits(Framework::React), "engine={id}");
        }
    }

    #[test]
    fn vanilla_extract_works_on_both_frameworks() {
        let spec = lookup("vanilla-extract").unwrap();
        assert!(spec.framework.permits(Framework::React));
        assert!(spec.framework.permits(Framework::Vue));
    }

    /// Panda 0.47.x's PostCSS factory emission is broken; require `^1.x` or above.
    #[test]
    fn panda_pinned_to_v1_or_above() {
        let spec = lookup("panda").unwrap();
        for (pkg, range) in spec.npm_devdeps {
            let stripped = range.trim_start_matches('^');
            let major: u32 = stripped
                .split('.')
                .next()
                .and_then(|s| s.parse().ok())
                .unwrap_or_else(|| panic!("Panda devDep `{pkg}` has unparseable range `{range}`"));
            assert!(
                major >= 1,
                "Panda devDep `{pkg}` pinned to `{range}` — must be ^1.x or above (0.47.x's postcss factory emission is broken)"
            );
        }
    }

    /// StyleX and Windi CSS emit CSS into fixed virtual modules that must be
    /// prepended to the scratch entry.
    #[test]
    fn fixed_virtual_module_engines_declare_entry_imports() {
        let stylex = lookup("stylex").unwrap();
        assert_eq!(stylex.entry_imports, &["virtual:stylex.css"]);
        assert!(!stylex.runtime);

        let windi = lookup("windi-css").unwrap();
        assert_eq!(windi.entry_imports, &["virtual:windi.css"]);
        assert!(!windi.runtime);
    }

    /// Panda's `@layer` CSS path is user-defined (`cssEngineImports`), so
    /// `entry_imports` must remain empty.
    #[test]
    fn panda_has_no_fixed_entry_imports() {
        let panda = lookup("panda").unwrap();
        assert!(
            panda.entry_imports.is_empty(),
            "panda must keep entry_imports empty — its @layer CSS path is user-defined; \
             cssEngineImports captures it explicitly"
        );
        assert!(!panda.runtime);
    }

    #[test]
    fn runtime_engines_marked_runtime_true() {
        let runtime_ids: Vec<&str> =
            ALL.iter().filter(|e| e.runtime).map(|e| e.id).collect();
        assert!(runtime_ids.contains(&"aphrodite"), "got {runtime_ids:?}");
        for id in runtime_ids {
            let spec = lookup(id).unwrap();
            assert!(spec.runtime, "engine={id} should be runtime:true");
            assert!(
                spec.entry_imports.is_empty(),
                "engine={id} is runtime; entry_imports must be empty"
            );
        }
        for id in ["vanilla-extract", "linaria", "pigment-css", "macaron"] {
            let spec = lookup(id).unwrap();
            assert!(!spec.runtime, "engine={id} should be runtime:false");
        }
    }

    /// `@pigment-css/vite-plugin` tops out at `0.0.30` on npm; caret on `0.0.x`
    /// requires an exact patch match.
    #[test]
    fn pigment_version_resolves() {
        let spec = lookup("pigment-css").unwrap();
        let (_, range) = spec.npm_devdeps[0];
        assert_eq!(
            range, "^0.0.30",
            "pigment-css pin must be `^0.0.30` — caret on 0.0.x requires the exact patch and 0.0.30 is the highest published version (verify with `npm view @pigment-css/vite-plugin versions` before bumping)"
        );
    }
}
