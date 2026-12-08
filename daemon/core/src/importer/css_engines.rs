//! Registry of build-time CSS-in-JS engines the daemon knows how to wire
//! into the scratch toolchain.
//!
//! Modern design systems are increasingly built around a Vite/Babel/PostCSS
//! plugin that extracts CSS at build time. `vanilla-extract` is the
//! motivating case (Affine `packages/frontend/component` imports
//! `.css.ts` files at module top level; without
//! `@vanilla-extract/vite-plugin` in the scratch the bundle compiles but
//! the canvas throws `Styles were unable to be assigned to a file` on
//! first import, and `cssBytes` is silently `0`). The same shape applies
//! to Linaria (now `@wyw-in-js/vite`), Pigment CSS, StyleX, Compiled,
//! Macaron, and Panda CSS, so this module covers all seven with a single
//! registry-driven plumbing path.
//!
//! Three integration shapes:
//!   1. **Drop-in Vite plugin** (vanilla-extract, Linaria, Pigment CSS,
//!      Macaron): one extra import + one entry in the `plugins:` array
//!      of `vite.config.mjs`, plus matching `devDependencies` in the
//!      scratch `package.json`.
//!   2. **Babel-plugin-nested-in-react** (Compiled, partially StyleX):
//!      the plugin lives inside `@vitejs/plugin-react`'s `babel.plugins`
//!      array rather than at the top level. The bundler conditionally
//!      rewrites the `react()` call's signature when `react_babel_plugins`
//!      is non-empty.
//!   3. **Codegen + PostCSS** (Panda): a `panda codegen` subprocess
//!      runs before `vite build` to generate the `styled-system/`
//!      directory the user's source imports from, plus a PostCSS plugin
//!      goes into `postcss.config.js`. Requires an explicit
//!      `panda.config.*` path on the sidecar, following the same "ask,
//!      don't detect" principle that drove the Tailwind v3 config rewrite.
//!
//! The runtime never reads this module; it only feeds the daemon's
//! bundle-build path. Engine selection lives in the manifest's `cssEngine`
//! field in `statecraft.yaml` (edit + save to change it); the bundler
//! resolves that string against this registry on every build.

use std::path::Path;

use crate::importer::bundler::Framework;

/// Which frameworks a given engine's scratch wiring supports. Statecraft
/// projects are single-framework per design system, and not every
/// engine has both a React and a Vue integration: Compiled is React
/// only, Pigment ships separate React and Vue Vite plugins, StyleX has
/// a Babel plugin path that's React-shaped. When the user selects a
/// project framework that doesn't match the engine's scope, the
/// bundler hard-errors at preflight with a clean message rather than
/// silently producing a broken bundle.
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

/// Optional pre-build codegen step (used by Panda CSS). The command runs
/// from the install cwd before `vite build` so the generated
/// `styled-system/` directory is on disk when Vite resolves the user's
/// imports.
#[derive(Debug, Clone, Copy)]
pub struct CodegenSpec {
    /// Bare executable name as it would resolve from the install cwd's
    /// `node_modules/.bin` (e.g. `"panda"`). The bundler routes through
    /// the same `sh -c` wrapper the workspace-build command uses, so
    /// the user's package-manager binary on PATH resolves it.
    pub binary: &'static str,
    /// Verb passed to the binary (e.g. `"codegen"`).
    pub subcommand: &'static str,
    /// When `true`, the bundler appends `--config <abs-path>` from the
    /// sidecar's config field (see `requires_config_field` below).
    /// Panda's CLI accepts this; future engines with different flag
    /// shapes will need their own knob.
    pub pass_config_flag: bool,
}

/// One engine's wiring instructions. Lives as a `&'static` literal so
/// adding a new engine is a single addition to the [`lookup`] match arm.
#[derive(Debug, Clone, Copy)]
pub struct CssEngineSpec {
    /// Stable id used in the sidecar, CLI flag, and tray select. Keep
    /// kebab-case (matches the npm-package conventions).
    pub id: &'static str,
    /// Display label surfaced in `_status.md` and the tray.
    pub display: &'static str,
    /// devDependencies to add to the scratch `package.json` when this
    /// engine is selected. Each tuple is `(package, semver-range)`.
    /// Pinned to known-good as-of-write versions; bumped manually as
    /// we test newer releases.
    pub npm_devdeps: &'static [(&'static str, &'static str)],
    /// Raw `import …;` lines spliced into the top of the synthesised
    /// `vite.config.mjs` (above the `defineConfig` block).
    pub vite_imports: &'static [&'static str],
    /// Raw plugin-array entries spliced into the `plugins: [ ... ]`
    /// list (e.g. `"vanillaExtractPlugin()"`). Comma + indentation are
    /// added by the bundler.
    pub vite_plugins: &'static [&'static str],
    /// Babel plugin identifiers spliced into the `@vitejs/plugin-react`
    /// `babel.plugins` array. Each entry is the raw JS form the
    /// bundler emits inside a `[` ... `]` literal — either a bare
    /// string (`"\"@compiled/babel-plugin\""`) or a `[name, options]`
    /// pair for plugins that need configuration. The bundler swaps the
    /// `react()` call's signature when this slice is non-empty.
    pub react_babel_plugins: &'static [&'static str],
    /// PostCSS plugin package names to emit in `postcss.config.js`.
    /// Each entry is the bare package name (e.g. `"@pandacss/postcss"`)
    /// the bundler embeds as a string key in PostCSS's object-shape
    /// plugins config — works in both ESM and CJS without an explicit
    /// `import` / `require`. Combined with the Tailwind v3 PostCSS
    /// plugin block when both are active.
    pub postcss_plugins: &'static [&'static str],
    /// Side-effect imports the scratch bundle entry has to prepend for
    /// this engine's CSS to land in the published bundle. Each entry
    /// is a raw module specifier the daemon emits as
    /// `import '<entry>';` at the top of `bundle-entry.tsx`. For
    /// engines whose Vite plugin emits a virtual CSS module that the
    /// user is responsible for importing (StyleX → `virtual:stylex.css`,
    /// Windi → `virtual:windi.css`), this is non-empty and fixed.
    /// For self-discovery plugins (vanilla-extract, linaria/wyw,
    /// pigment, macaron, astroturf) and runtime CSS-in-JS (Emotion,
    /// styled-components, Stitches, Goober, JSS, Theme UI, Fela,
    /// Compiled), this is empty, because those engines either crawl the
    /// component tree on their own or inject styles at render time.
    /// For Panda the path is user-defined (`@layer` directives live
    /// wherever the user puts their CSS), so the default stays empty
    /// here and the CLI prompts the user to declare the path explicitly
    /// via `cssEngineImports`, which the bundler appends to this list
    /// at synthesis time (see
    /// `crate::importer::bundler::synthesise_local_entry`).
    pub entry_imports: &'static [&'static str],
    /// When `true`, this engine injects styles at render time via a
    /// runtime library, with no build-time CSS extraction. A 0 KB CSS
    /// bundle is the expected outcome and `_status.md` reports it as a
    /// neutral note ("runtime CSS-in-JS") rather than the "Heads up:
    /// bundle has 0 KB CSS" warning. Covers Emotion, styled-components, Stitches,
    /// Goober, JSS, Theme UI, Fela, and Compiled (whose babel plugin
    /// rewrites to `<CC>`/`<CS>` runtime components rather than a
    /// `.css` file).
    pub runtime: bool,
    /// Pre-`vite build` codegen step. `None` for engines that need no
    /// codegen prereq.
    pub codegen: Option<CodegenSpec>,
    /// When `Some(field_name)`, the build path requires a non-empty
    /// path stored in that sidecar field (currently only
    /// `"pandaConfig"`). The bundler surfaces a remediation hint
    /// pointing at the relevant CLI flag when the field is empty.
    pub requires_config_field: Option<&'static str>,
    /// Which project framework(s) this engine's scratch wiring
    /// supports. The bundler hard-errors on mismatch (see
    /// `FrameworkScope::permits`).
    pub framework: FrameworkScope,
    /// Packages that have to be installed in `<install_cwd>/node_modules/`
    /// (the user's own repo rather than the scratch) for the engine's
    /// build pipeline to function. Verified after install and before the
    /// vite build; a missing peer aborts with a clean
    /// "your demo's install didn't put X in node_modules" error.
    ///
    /// Use this for packages whose lookup is anchored at `install_cwd`
    /// rather than the scratch, typically because the engine's plugin
    /// invokes babel/eval with a `filename` at the demo root, so
    /// node's preset/plugin/require resolution walks up from there.
    /// List only the transitives that extracted or eval'd code
    /// `require()`s directly, not the whole tree.
    /// Currently only Macaron has a non-empty list.
    pub host_peer_deps: &'static [&'static str],
}

const VANILLA_EXTRACT: CssEngineSpec = CssEngineSpec {
    id: "vanilla-extract",
    display: "vanilla-extract",
    npm_devdeps: &[
        // v5.x bump (was ^4.0.18): v4 pulled @vanilla-extract/compiler@0.1.3
        // which mishandles outside-root `/@fs/<abs>` URLs by re-joining
        // them with viteRoot (issue #43 — only manifests on Linux where
        // /tmp/scratch and /home/runner/work/<repo> are disjoint
        // subtrees). v5 pulls @vanilla-extract/compiler@^0.7.0, which
        // split out as a separate package and rewrote the module-ID
        // computation. Vite peer range is `^5.0.0 || ^6.0.0 || ^7.0.0
        // || ^8.0.0`, compatible with our scratch's `vite ^5.4.10`.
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
    // Pre-emptively include TS/JSX globs so the plugin transforms
    // .tsx sources too (its default only catches .js/.ts unless told).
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
    // Pigment ships `@pigment-css/vue-plugin` separately. Day-one
    // support is React-only; a `pigment-css-vue` id can be registered
    // alongside when a Vue user hits the gap.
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
    // `vite-plugin-stylex-dev` registers a virtual `virtual:stylex.css`
    // module that aggregates every `stylex.create(...)` call's emitted
    // CSS. The user (or any consumer of their components) has to import
    // it for the CSS to land in the bundle. In a normal Vite app this
    // happens in `src/main.tsx`; in Statecraft's bundle we only see
    // the component-entry file the user named in `build.entry`, which
    // typically doesn't import it. Prepending the import here closes
    // the gap without forcing every StyleX demo to add a Statecraft-
    // specific import to its source. The specifier is fixed: every
    // StyleX project ships the same virtual module name.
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
    // Compiled doesn't ship a top-level Vite plugin; its babel plugin
    // nests inside @vitejs/plugin-react. No vite imports / plugins;
    // the bundler emits its babel entry via the React plugin's
    // `babel.plugins` list.
    vite_imports: &[],
    vite_plugins: &[],
    react_babel_plugins: &["\"@compiled/babel-plugin\""],
    postcss_plugins: &[],
    // Compiled is runtime CSS-in-JS: the babel plugin rewrites
    // `css()` / `styled.*` calls to `<CC>` / `<CS>` React components
    // that inject `<style>` tags at render time. No build-time CSS
    // extraction happens; a 0 KB CSS bundle is the expected outcome.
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
    // Macaron's pipeline resolves several lookups from the demo root
    // (babel preset resolution + vanilla-extract eval of extracted
    // .css.ts files via CJS require). For pnpm-installed demos those
    // transitives live in `.pnpm/node_modules` rather than at the
    // top-level. The `NODE_PATH` env var Statecraft sets when spawning
    // vite (see `run_vite_build`) handles that, so we don't need a
    // peer-presence check here.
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
    // `vite-plugin-windicss` registers a virtual `virtual:windi.css`
    // module the same way Tailwind v3 expects `@tailwind` directives
    // in a real CSS file. The user (or any consumer of their
    // components) must import it for the generated utility CSS to
    // land in the bundle. Same pattern as StyleX: the specifier is
    // fixed across every Windi project.
    //
    // Windi CSS is in maintenance mode (succeeded by UnoCSS), but a
    // non-trivial number of older codebases still ship with it.
    // Registered for completeness; new projects should prefer UnoCSS
    // via the dedicated `unocss.build` block.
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
    // Kuma UI is a hybrid engine: by default it injects styles at
    // render time (runtime mode), and opt-in static-extract mode
    // emits a CSS file via the same Vite plugin. The default mode is
    // runtime-only, so we mark it as such here, and a 0 KB CSS bundle
    // is the expected outcome for most Kuma projects. Users who
    // enable static extraction in their `kuma.config.ts` and need
    // the resulting CSS bundle to ship can declare the path via
    // `cssEngineImports` in their `statecraft.yaml`.
    entry_imports: &[],
    runtime: true,
    codegen: None,
    requires_config_field: None,
    framework: FrameworkScope::React,
    host_peer_deps: &[],
};

// Runtime CSS-in-JS engines. These don't need a Vite plugin, Babel
// plugin, codegen step, or entry import, because the engine's runtime
// library injects `<style>` tags at render time. The registry entry
// exists so the user can declare `cssEngine: emotion` (etc.) in their
// YAML and have the validator accept it, the CLI's import picker list
// it, and `_status.md` report "runtime CSS-in-JS, 0 KB bundle is
// expected" instead of the "Heads up: bundle has 0 KB CSS" warning.
//
// npm_devdeps stays empty for these. The user's repo carries the
// runtime library as a regular dep and the Statecraft bundle
// externalizes it (the canvas resolves it via importmap at render
// time). Adding them to scratch devDeps would be wasteful and could
// conflict with the user's pinned version.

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

/// Khan Academy's own CSS-in-JS runtime, and what every Khan front end is
/// built on — `wonder-blocks` is a well-maintained public design system that
/// uses nothing else. Aphrodite buffers rules and flushes them into
/// `document.head` at render, so a 0 KB `bundle.css` is the correct output.
///
/// Measured in the Play viewer on 2026-09-08 rather than assumed: the parent
/// document carries **0** `<style data-aphrodite>` tags, the `about:srcdoc`
/// frame carries **1**, holding 74,031 bytes of generated CSS across 88 nodes.
/// The engine works correctly in the frame realm; the only defect was that we
/// had no way to say so, and the manifest carried a 20-line comment explaining
/// why to ignore `css_empty`. Naming one of the other runtime engines instead
/// would have silenced a real signal under a false label.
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
    // Panda's CSS hookup is a user-authored CSS file containing
    // `@layer reset, base, tokens, recipes, utilities;` (or whatever
    // subset of layers the project's panda.config enables). The
    // `@pandacss/postcss` plugin substitutes those layers with
    // generated CSS at build time. The file's path is user-defined
    // (`src/styles/index.css` is the most common convention but not
    // canonical) so there's no fixed default we can ship here. The
    // CLI prompt makes `cssEngineImports` required for Panda, for the
    // same reason `pandaConfig` is required.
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

/// Every engine the registry knows how to wire. Order is the on-TTY
/// prompt's select-list order: compile-time engines first (the ones
/// that meaningfully change the scratch toolchain), then runtime
/// CSS-in-JS engines (which need no plugin wiring; registration is
/// for catalogue completeness so the validator accepts the id and
/// `_status.md` reports "runtime — 0 KB CSS expected" instead of the
/// missing-CSS warning).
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
    // Pure-runtime CSS-in-JS: no plugin wiring needed, registered
    // for picker completeness and `_status.md` accuracy.
    &EMOTION,
    &STYLED_COMPONENTS,
    &STITCHES,
    &GOOBER,
    &JSS,
    &THEME_UI,
    &FELA,
    &APHRODITE,
];

/// Stable ids in display order, derived from [`ALL`].
///
/// This was a hand-kept parallel list, and by the time anyone looked it had
/// drifted: it ordered `windi-css, panda, kuma-ui` where the CLI's own copy
/// said `windi-css, kuma-ui, panda`, and the CLI never read it at all despite
/// this doc comment saying it existed for exactly that. Three copies of one
/// list is two too many, so there is now one and everything reads it.
pub fn engine_ids() -> Vec<&'static str> {
    ALL.iter().map(|e| e.id).collect()
}

/// Look up a registered engine by its `cssEngine` sidecar string. Returns
/// `None` for `"none"`, the empty string, or any unrecognised value;
/// callers treat those identically (no engine wired).
pub fn lookup(id: &str) -> Option<&'static CssEngineSpec> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return None;
    }
    ALL.iter()
        .copied()
        .find(|spec| spec.id.eq_ignore_ascii_case(trimmed))
}

/// Normalise a user-supplied CSS-engine id. Accepts any casing, trims
/// whitespace, treats `"none"` / empty as "no engine" (returns
/// `Ok(None)`). Anything else hard-errors so a typo at the CLI is
/// rejected before it lands in the sidecar.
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

/// Conventional repo-relative paths the CLI / tray surface as hint
/// text when asking where the user's `panda.config.*` lives.
/// Mirrors the [`crate::importer::bundler::TAILWIND_CONFIG_CONVENTIONS`]
/// pattern: the list never feeds a prompt default (the previous
/// auto-pre-fill rabbit-holed users in monorepos), only orientation
/// text printed above an empty input.
pub const PANDA_CONFIG_CONVENTIONS: &[&str] = &[
    "panda.config.ts",
    "panda.config.js",
    "panda.config.mjs",
    "panda.config.cjs",
];

/// Collect every conventional `panda.config.*` path that exists on
/// disk inside `repo_root`. Hint text only. The empty case is the
/// caller's signal to print the full conventional list as "checked
/// but not found" orientation.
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
        // Compiled, Pigment and StyleX are React-only; confirm the
        // framework gating fires.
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

    /// Panda 0.47 was the previous pin; the demo-suite CI surfaced that
    /// its postcss plugin needs both factory-call emission and a 1.x
    /// bump. Guard against an accidental downgrade.
    #[test]
    fn panda_pinned_to_v1_or_above() {
        let spec = lookup("panda").unwrap();
        for (pkg, range) in spec.npm_devdeps {
            // Caret ranges only — pull the major out of "^X.Y.Z".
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

    /// StyleX and Windi CSS both register virtual-module entry imports
    /// that the bundler prepends to the scratch entry. Without these,
    /// the plugins emit CSS into a virtual module that nothing
    /// consumes, giving a silent 0 KB CSS bundle and an unstyled
    /// canvas. Guard the contract.
    #[test]
    fn fixed_virtual_module_engines_declare_entry_imports() {
        let stylex = lookup("stylex").unwrap();
        assert_eq!(stylex.entry_imports, &["virtual:stylex.css"]);
        assert!(!stylex.runtime);

        let windi = lookup("windi-css").unwrap();
        assert_eq!(windi.entry_imports, &["virtual:windi.css"]);
        assert!(!windi.runtime);
    }

    /// Panda has no fixed `entry_imports` default, because the `@layer`
    /// directive CSS lives at a user-defined path, so the CLI prompt
    /// makes `cssEngineImports` required at import time. Guard
    /// against a future "let's pick a default path" reflex (the
    /// path varies enough across Panda projects that any default
    /// would be wrong more often than right).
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

    /// Runtime CSS-in-JS engines (Emotion, styled-components, Stitches,
    /// Goober, JSS, Theme UI, Fela, Compiled) must be flagged
    /// `runtime: true` so the `_status.md` 0-KB-CSS hint becomes a
    /// neutral note instead of a "Heads up" warning. Self-discovery
    /// compile-time engines stay `runtime: false`.
    #[test]
    fn runtime_engines_marked_runtime_true() {
        // Derived from the registry rather than listed again: a fourth copy of
        // this set is how the last one went stale.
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

    /// `@pigment-css/vite-plugin` tops out at 0.0.30 on npm. Caret on
    /// 0.0.x requires exact-patch, so any pin above ^0.0.30 resolves to
    /// zero versions and fails CI. Guard the literal so a future "bump
    /// patch" reflex catches the registry-shape constraint at test time
    /// rather than at publish time.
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
