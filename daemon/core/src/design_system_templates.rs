//! YAML templates for fresh design systems, behind the CLI's
//! `design-system create` command.
//!
//! These are the only copy. They began as a Rust mirror of four
//! template functions in `src/adapters/yamlSchema.ts`, hand-synced. On
//! 2026-07-26 the editor's hand-authoring form was deleted (nobody
//! hand-authors a DS in the UI) and the TypeScript emitters went with
//! it, leaving `yamlSchema.ts` schema-only and nothing to sync
//! against.
//!
//! This is stable, hand-tuned starter content, and both agents and
//! humans read the onboarding comments in it. Regenerating it through
//! the typed `DesignSystemYamlOut` would lose those comments, so it
//! stays a set of string templates.

/// `--from none` — design system with no runtime module. Native HTML
/// tags (div, button, …) are always available; this stub is the
/// starting point for "plain HTML", CSS-only frameworks, or
/// tokens-and-snippets-only kits.
///
/// `framework` controls only the wording of the onboarding comments;
/// the YAML body is identical for React and Vue. Framework lives on
/// the Convex `designSystems.framework` column, not in the YAML.
pub fn none_template(name: &str, framework: &str) -> String {
    let runtime_phrase = match framework {
        "vue" => "in the Vue runtime",
        _ => "in react-live",
    };
    format!(
        r#"# Design system with no external module. Native HTML tags (div, button,
# input, …) are always available {runtime_phrase} — add entries to `components`
# to surface them with authored snippets and prop schemas in the editor.
# Use this starter for plain HTML, CSS-only libraries (load via
# `stylesheets`), or a tokens-and-snippets-only design language.

name: {name}
source:
  none: true

# Global stylesheets loaded into each preview iframe's <head>. Point these at
# your hosted CSS if you're building on a CSS-only framework.
stylesheets: []

# Raw CSS injected into each preview iframe's <head>:
globalCss: ""

tokens:
  colors: {{}}
  spacing: {{}}
  radii: {{}}

# Prop schema used for elements not listed in `components`. A starting
# point that keeps className/style available on every tag.
fallbackProps:
  - name: children
    type: expression
    label: Content
  - name: className
    type: string
    label: Class Name
  - name: style
    type: expression
    label: Style Object

components: []
"#,
        name = yaml_string(name),
    )
}

/// `--from npm` — pull components from an npm-published library through
/// esm.sh. Caller fills in `--package` and `--version`.
///
/// `framework` controls the wording and the importmap-example hint, and
/// drops the React-only `styleCache` block for Vue. The YAML body is
/// otherwise identical.
pub fn npm_template(package: &str, version: &str, name: &str, framework: &str) -> String {
    let is_vue = framework == "vue";
    let header = if is_vue {
        "# Design system configuration for an npm-published component library.\n# The package must export Vue 3 components and ship as ESM."
    } else {
        "# Design system configuration for an npm-published component library.\n# The package must be ESM-compatible and work with React 19."
    };
    let importmap_externals = if is_vue {
        "?exports=X&external=vue"
    } else {
        "?exports=X&external=react,react-dom"
    };
    let style_cache_block = if is_vue {
        // Vue libraries that ship scoped styles or <style> blocks inside
        // SFCs work without configuration; the only knob a Vue user needs
        // here is `stylesheets:` further down for global CSS.
        "# Vue libraries that ship scoped styles or single-file-component <style>\n# blocks work without extra configuration. For libraries that inject\n# global stylesheets at runtime, load them via the `stylesheets:` list\n# below instead."
    } else {
        "# Optional. Each design system renders in its own sandboxed iframe, so a\n# CSS-in-JS library's styles land in that frame and render correctly with no\n# config. Declaring an engine is an optimisation: it externalises that engine\n# so this library and any additionalModules share one instance (same theme/\n# cache). Supported engines:\n#\n#   kind: emotion           — Chakra, MUI, Mantine, Theme UI, Joy UI\n#   kind: antd-cssinjs      — Ant Design\n#   kind: griffel           — Fluent UI v9\n#   kind: styled-components — Grommet, Primer, older styled ecosystems\n#   kind: styletron         — Base Web\n# styleCache:\n#   kind: emotion"
    };
    format!(
        r#"{header}
#
# === When things break: common esm.sh failure modes and how to fix them ===
#
# "doesn't provide an export named: 'X'"
#     The library (or a transitive dep) uses CJS `Object.defineProperty`
#     re-exports that esm.sh's static analyzer can't see. Add the owning
#     package to `source.external` below, then register an importmap entry
#     in `index.html` pointing at
#     `https://esm.sh/<pkg>@<version>{importmap_externals}`.
#     esm.sh will synthesize the named export from the default. See
#     `convex/builtin/antDesign.ts` for a working three-package example.
#
# "Named export(s) not found in <pkg>: X"
#     The name you put in `scope` isn't an export of the package. If it
#     only exists on the default export, use `scope: ["default as X"]` to
#     alias the default.
#
# "404 Not Found" on an esm.sh URL
#     Check `source.version`. For a bad transitive, pin via `deps`.
#
# Libraries whose peer versions esm.sh picks incorrectly (e.g. Mantine →
# @mantine/hooks, Chakra v3 → @emotion/is-prop-valid): pin via `deps`.

name: {name}
source:
  npm: {package}
  version: {version}
  # Pin peer-dep versions so esm.sh resolves them correctly.
  # deps:
  #   "@some/peer": "^1.2.3"
  # Packages to emit as bare-specifier imports so the host importmap can
  # catch them. Use this alongside an importmap entry with `?exports=…` to
  # work around the CJS→ESM named-export gap (see above).
  # external: []
  # Subpaths can be appended directly to `npm` (e.g. "@mui/material/styles").

# Named exports from the package to expose as components. Use "default as
# Button" syntax to alias the default export; "Foo as Bar" to rename a named
# export.
scope: []

# Secondary npm modules loaded into the same component scope. Typical use:
# icon packs or subpath entry points that ship separately from the main
# package.
#
# additionalModules:
#   - npm: "@radix-ui/react-icons"
#     version: "^1.3.0"
#     scope: [HeartIcon, StarIcon]
#     # scopeNamespace: Icons

# Root-level provider chain. Each entry wraps the next one's output; the last
# one wraps `children`. Use `siblings` for side-effect components that
# must live inside a provider but don't compose as a wrapper (MUI's
# CssBaseline, Chakra's ColorModeScript).
# providers:
#   - import: ThemeProvider
#     props: {{}}
#     siblings:
#       - import: CssBaseline
#   - import: ToastProvider
#     props: {{}}

{style_cache_block}

# Global stylesheets loaded into each preview iframe's <head>:
stylesheets: []

# Font families loaded into each preview iframe. CSS URLs (Google Fonts,
# Fontshare) emit as <link rel="stylesheet">; direct font files emit as
# @font-face rules.
# fonts:
#   - family: Inter
#     url: "https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap"

# Raw CSS injected into each preview iframe's <head>:
globalCss: ""

# Tailwind Play CDN runs inside the preview iframe — preflight and utilities
# work naturally, nothing leaks into the editor.
tailwind:
  render:
    enabled: false

tokens:
  colors: {{}}
  spacing: {{}}
  radii: {{}}

components: []
"#,
        name = yaml_string(name),
        package = yaml_string(package),
        version = yaml_string(version),
    )
}

/// `--from css` — back the design system with a plain CSS stylesheet
/// (Bootstrap, Bulma, custom kit). Caller passes `--stylesheet <url>`
/// and zero or more `--component <Name>` flags.
///
/// `framework` controls only the wording of the wrapper-synthesis
/// comment. The actual wrapper synthesis happens in the resolver
/// (`src/adapters/resolver.ts` for React, with a Vue specialisation
/// that emits component specs materialised inside the Vue iframe).
pub fn css_template(
    stylesheet_url: &str,
    component_names: &[String],
    name: &str,
    framework: &str,
) -> String {
    let wrapper_phrase = if framework == "vue" {
        "a tiny Vue wrapper component"
    } else {
        "a tiny React wrapper"
    };
    let safe_names: Vec<&String> = component_names
        .iter()
        .filter(|n| is_valid_component_ident(n))
        .collect();

    let components_block = if safe_names.is_empty() {
        "  []".to_string()
    } else {
        safe_names
            .iter()
            .map(|n| component_block(n))
            .collect::<Vec<_>>()
            .join("\n")
    };

    format!(
        r#"# Design system backed by a plain CSS stylesheet. The resolver synthesises
# {wrapper_phrase} per entry in `components` that has a `cssMapping`:
# it renders the mapped HTML tag, merges `defaultClass` + variant classes +
# any user-supplied className, and spreads every other prop as an HTML
# attribute. Components without a `cssMapping` fall through to native HTML.
#
# Each variant entry is either:
#   - a string → boolean-style: a truthy prop adds the class
#       variants: {{ dismissible: "alert-dismissible" }}
#   - a map    → enum-style: the prop value indexes into the class map
#       variants: {{ variant: {{ primary: "btn-primary", ghost: "btn-ghost" }} }}
# Prop names referenced in `variants` should appear in `props` with
# matching `options` so the Properties panel surfaces the right editor.

name: {name}
source:
  css: true

# Stylesheet loaded into every preview iframe's <head>. Add more below if
# your kit splits into multiple files (utilities.css, icons.css, …).
stylesheets:
  - {stylesheet}

# Raw CSS injected into each preview iframe's <head>:
globalCss: ""

tokens:
  colors: {{}}
  spacing: {{}}
  radii: {{}}

# Prop schema used for elements not listed in `components`. Keeps className
# and style editable on every tag by default.
fallbackProps:
  - name: children
    type: expression
    label: Content
  - name: className
    type: string
    label: Class Name
  - name: style
    type: expression
    label: Style Object

components:
{components_block}
"#,
        name = yaml_string(name),
        stylesheet = yaml_string(stylesheet_url),
        components_block = components_block,
    )
}

fn component_block(name: &str) -> String {
    let quoted = yaml_string(name);
    let snippet = yaml_string(&format!("<{name}></{name}>"));
    format!(
        r#"  - label: {quoted}
    tagName: {quoted}
    category: Components
    snippet: {snippet}
    props: []
    cssMapping:
      # Fill these in: the HTML tag this component renders as, the class
      # that's always applied, and any variant mappings tied to props.
      tag: div
      defaultClass: ""
      # variants:
      #   variant:
      #     primary: btn-primary
      #     secondary: btn-secondary
      # slots:
      #   - name: Header
      #     tag: header
      #     className: card-header"#
    )
}

fn is_valid_component_ident(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric())
}

/// Mirror of the UI's `yamlString()` helper: emit the value as a bare
/// scalar when it's "obviously safe" (only `\w-./@` characters and no
/// leading `@`), otherwise JSON-encode for unambiguous quoting.
pub fn yaml_string(s: &str) -> String {
    let safe_bare = !s.is_empty()
        && !s.starts_with('@')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '@'));
    if safe_bare {
        s.to_string()
    } else {
        // serde_json::to_string produces a valid double-quoted JSON string,
        // which is also valid YAML flow scalar.
        serde_json::to_string(s).unwrap_or_else(|_| format!(r#""{}""#, s.replace('"', "\\\"")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yaml_string_bare() {
        assert_eq!(yaml_string("acme"), "acme");
        assert_eq!(yaml_string("react-bootstrap"), "react-bootstrap");
        assert_eq!(yaml_string("5.3.0"), "5.3.0");
        assert_eq!(yaml_string("foo/bar"), "foo/bar");
    }

    #[test]
    fn yaml_string_quoted() {
        // Leading `@` is reserved in YAML even though every other char is safe.
        assert_eq!(yaml_string("@mui/material"), r#""@mui/material""#);
        // Spaces aren't in the safe charset.
        assert_eq!(yaml_string("Hello World"), r#""Hello World""#);
        // URLs contain `:` so they get quoted, matching the UI's yamlString.
        assert_eq!(
            yaml_string("https://example.com/style.css"),
            r#""https://example.com/style.css""#
        );
        assert_eq!(yaml_string(""), "\"\"");
        assert_eq!(yaml_string("with \"quotes\""), r#""with \"quotes\"""#);
    }

    #[test]
    fn none_template_renders() {
        let yaml = none_template("Acme", "react");
        assert!(yaml.contains("name: Acme"));
        assert!(yaml.contains("source:\n  none: true"));
        assert!(yaml.contains("in react-live"));
    }

    #[test]
    fn none_template_vue_swaps_runtime_phrase() {
        let yaml = none_template("Acme", "vue");
        assert!(yaml.contains("in the Vue runtime"));
        assert!(!yaml.contains("react-live"));
    }

    #[test]
    fn npm_template_quotes_scope() {
        let yaml = npm_template("@mui/material", "5.15.0", "MUI", "react");
        assert!(yaml.contains(r#"npm: "@mui/material""#));
        assert!(yaml.contains("version: 5.15.0"));
        assert!(yaml.contains("name: MUI"));
        assert!(yaml.contains("React 19"));
        assert!(yaml.contains("styleCache"));
    }

    #[test]
    fn npm_template_vue_drops_react_phrasing() {
        let yaml = npm_template("@hoppscotch/ui", "0.2.5", "Hoppscotch UI", "vue");
        assert!(yaml.contains("Vue 3"));
        assert!(!yaml.contains("React 19"));
        // The styleCache block enumerates Emotion / antd-cssinjs / Griffel /
        // styled-components / styletron, all React-side runtimes. Confirm
        // we drop the lot for Vue.
        assert!(!yaml.contains("styleCache"));
        assert!(!yaml.contains("kind: emotion"));
        assert!(!yaml.contains("antd-cssinjs"));
        assert!(yaml.contains("external=vue"));
    }

    #[test]
    fn css_template_filters_invalid_components() {
        let yaml = css_template(
            "https://cdn.example.com/kit.css",
            &["Button".to_string(), "card".to_string(), "Card".to_string()],
            "Kit",
            "react",
        );
        // "Button" and "Card" pass the PascalCase filter; "card" is dropped.
        assert!(yaml.contains("label: Button"));
        assert!(yaml.contains("label: Card"));
        assert!(!yaml.contains("label: card"));
    }

    #[test]
    fn css_template_empty_components_renders_empty_array() {
        let yaml = css_template("https://example.com/style.css", &[], "Kit", "react");
        assert!(yaml.contains("components:\n  []"));
    }

    #[test]
    fn css_template_vue_swaps_wrapper_phrase() {
        let yaml = css_template("https://example.com/style.css", &[], "Kit", "vue");
        assert!(yaml.contains("Vue wrapper"));
        assert!(!yaml.contains("React wrapper"));
    }
}
