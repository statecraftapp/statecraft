//! Canonical Tailwind / UnoCSS utility safelist for Statecraft states.
//!
//! Tailwind and UnoCSS are JIT and only scan the design system repo, never
//! Statecraft state JSX (which lives in Backend). Scanning the local sync
//! folder would break parity with CI (`statecraft publish`), which has no sync
//! folder, so the importer safelists the canonical utility surface up front.
//!
//! [`SURFACE_JSON`] is `include_str!`-ed from `src/utils/tailwind/utilitySurface.json`,
//! shared with the editor's Properties inspector so the inspector only offers
//! utilities the build emits. The built-in `defaultPalette*` block is kept as
//! fallback for design systems without semantic theme tokens.
//!
//! Dump the expanded surface with:
//! `cargo run -p statecraft-sync-core --example dump_utility_surface -- <globals.css>`

use serde::Deserialize;
use std::collections::BTreeSet;

/// The shared surface definition. Path is relative to this source file:
/// `daemon/core/src/importer/` → repo root → `src/utils/tailwind/`.
const SURFACE_JSON: &str = include_str!("../../../../src/utils/tailwind/utilitySurface.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expansion {
    #[allow(dead_code)]
    id: String,
    prefixes: Vec<String>,
    /// Name of a list in `scales`. Mutually exclusive with `values`.
    #[serde(default)]
    scale: Option<String>,
    /// Inline value list. Mutually exclusive with `scale`.
    #[serde(default)]
    values: Option<Vec<String>>,
    /// Extra values appended on top of `scale` (e.g. `auto` for margins).
    #[serde(default)]
    extra_values: Vec<String>,
    /// Also emit the `-` prefixed form (negative margins, insets).
    #[serde(default)]
    negatable: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Surface {
    scales: std::collections::HashMap<String, Vec<String>>,
    expansions: Vec<Expansion>,
    literals: Vec<String>,
    theme_color_prefixes: Vec<String>,
    default_palette_families: Vec<String>,
    default_palette_shades: Vec<String>,
    default_palette_keywords: Vec<String>,
    default_palette_prefixes: Vec<String>,
}

fn load() -> Option<Surface> {
    match serde_json::from_str::<Surface>(SURFACE_JSON) {
        Ok(s) => Some(s),
        Err(e) => {
            // Never fail a build over this. A missing safelist degrades to
            // repo-scanned utilities only, which is what shipped before this
            // module existed.
            tracing::warn!("[tailwind-surface] couldn't parse utilitySurface.json: {e}");
            None
        }
    }
}

/// Every class name in the surface, expanded.
///
/// `theme_colors` are the `--color-<name>` names harvested from the design
/// system's own `@theme` block (see [`theme_color_names`]); they're crossed
/// with the colour prefixes so a DS's semantic palette (`bg-background`,
/// `text-muted-foreground`) is covered without hard-coding anyone's token names.
pub fn expanded_classes(theme_colors: &[String]) -> Vec<String> {
    let Some(surface) = load() else {
        return Vec::new();
    };
    // BTreeSet: dedupe (prefix lists deliberately overlap, e.g. `w` appears in
    // both `sizeNumeric` and `sizeKeyword`) and keep output stable so the
    // generated CSS entry is byte-identical between builds.
    let mut out: BTreeSet<String> = BTreeSet::new();

    for exp in &surface.expansions {
        let mut values: Vec<String> = match (&exp.scale, &exp.values) {
            (Some(name), _) => surface.scales.get(name).cloned().unwrap_or_default(),
            (None, Some(vals)) => vals.clone(),
            (None, None) => Vec::new(),
        };
        values.extend(exp.extra_values.iter().cloned());
        for prefix in &exp.prefixes {
            for value in &values {
                out.insert(format!("{prefix}-{value}"));
                // `auto` has no meaningful negative form; skip it rather than
                // emitting `-mx-auto`, which Tailwind would reject.
                if exp.negatable && value != "auto" {
                    out.insert(format!("-{prefix}-{value}"));
                }
            }
        }
    }

    for lit in &surface.literals {
        out.insert(lit.clone());
    }

    for prefix in &surface.theme_color_prefixes {
        for color in theme_colors {
            out.insert(format!("{prefix}-{color}"));
        }
    }

    for prefix in &surface.default_palette_prefixes {
        for keyword in &surface.default_palette_keywords {
            out.insert(format!("{prefix}-{keyword}"));
        }
        for family in &surface.default_palette_families {
            for shade in &surface.default_palette_shades {
                out.insert(format!("{prefix}-{family}-{shade}"));
            }
        }
    }

    out.into_iter().collect()
}

/// `@source inline(...)` directives covering the whole surface (Tailwind v4).
///
/// Emitted as one class per directive rather than using Tailwind's brace
/// expansion. Brace syntax would be far more compact in the generated file,
/// but a single malformed group silently changes what a whole batch expands
/// to, and the failure looks identical to "the utility just isn't used",
/// which is the bug this module exists to prevent. Verbatim names are also
/// greppable: if `px-8` is missing from the bundle you can confirm in one
/// search whether it was ever asked for.
pub fn source_inline_directives(theme_colors: &[String]) -> String {
    let classes = expanded_classes(theme_colors);
    if classes.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    out.push_str(
        "\n/* Statecraft: utilities a state's JSX may use. State source lives in\n\
         \x20  Backend, so Tailwind's content scan never sees it — without these\n\
         \x20  the classes resolve to nothing. See importer/utility_surface.rs. */\n",
    );
    for class in &classes {
        out.push_str(&format!("@source inline({class:?});\n"));
    }
    out
}

/// The same surface as a Tailwind v3 `safelist` array body (no brackets).
pub fn v3_safelist_entries(theme_colors: &[String]) -> String {
    expanded_classes(theme_colors)
        .iter()
        .map(|c| format!("    {c:?},"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The same surface as a UnoCSS `safelist` array body (no brackets).
///
/// Shares the Tailwind surface verbatim: unmatched entries emit nothing and
/// never fail a build. `extra` carries manifest-specific classes
/// (`unocss.build.safelist` and icon tokens from `components[].snippet`), since
/// `presetIcons` icon sets are collection-dependent and unbounded.
pub fn unocss_safelist_entries(theme_colors: &[String], extra: &[String]) -> String {
    let mut classes: BTreeSet<String> = expanded_classes(theme_colors).into_iter().collect();
    classes.extend(extra.iter().cloned());
    classes
        .iter()
        .map(|c| format!("    {c:?},"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Icon-utility class tokens harvested from a manifest's `components[].snippet`
/// strings, so a palette entry like `<JIcon class="i-mdi:server" />` emits CSS
/// with no manifest key at all.
///
/// Deliberately a scan of the raw snippet text rather than an HTML parse: the
/// snippets are Vue templates or JSX, we don't control their shape, and
/// over-collecting a token that turns out not to be an icon costs one unused
/// safelist line. The shape matched is UnoCSS's `presetIcons` default prefix,
/// `i-<collection>-<name>` or `i-<collection>:<name>`.
pub fn icon_tokens_in(snippets: &[String]) -> Vec<String> {
    let mut out: BTreeSet<String> = BTreeSet::new();
    for snippet in snippets {
        for raw in snippet.split(|c: char| !(c.is_ascii_alphanumeric() || "-_:?/".contains(c))) {
            let token = raw.trim_end_matches(['-', ':', '/']);
            // `i-` alone, or `i-foo` with no collection separator, is not an
            // icon: `presetIcons` needs both a collection and a name.
            if !token.starts_with("i-") || token.len() < 5 {
                continue;
            }
            let body = &token["i-".len()..];
            let has_separator = body.contains(':') || body.matches('-').count() >= 1;
            if has_separator {
                out.insert(token.to_string());
            }
        }
    }
    out.into_iter().collect()
}

/// Harvest `--color-<name>` custom-property names from a design system's CSS.
///
/// Harvesting lets the colour half of the surface adapt to the user's design
/// system instead of hard-coding a token vocabulary. In Tailwind v4 the theme is
/// custom properties: a `@theme` block declaring `--color-muted-foreground`
/// makes `text-muted-foreground` and `bg-muted-foreground` valid utilities.
///
/// Deliberately a scan rather than a CSS parse. It runs over the raw text of
/// files we do not control, and over-collecting a name that turns out not to be a
/// colour costs one unused safelist entry, while a parser that chokes on
/// unfamiliar syntax would cost the whole colour surface.
pub fn theme_color_names(css: &str) -> Vec<String> {
    const NEEDLE: &str = "--color-";
    let mut out: BTreeSet<String> = BTreeSet::new();
    let mut from = 0;
    while let Some(rel) = css[from..].find(NEEDLE) {
        let start = from + rel + NEEDLE.len();
        let rest = &css[start..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .unwrap_or(rest.len());
        let name = &rest[..end];
        // `--color-` alone, or a trailing dash, isn't a usable utility suffix.
        if !name.is_empty() && !name.ends_with('-') {
            out.insert(name.to_string());
        }
        from = start + end.max(1);
    }
    out.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surface_json_parses_and_expands() {
        let classes = expanded_classes(&[]);
        assert!(
            !classes.is_empty(),
            "utilitySurface.json failed to parse — the safelist would silently be empty"
        );
    }

    #[test]
    fn covers_the_utilities_that_were_missing_in_the_wild() {
        // Regression guard: every one of these was measured missing from a
        // real built bundle, and each maps to something visible on screen.
        let theme = vec!["foreground".to_string(), "background".to_string()];
        let classes = expanded_classes(&theme);
        for needed in [
            "px-8",            // page container padding
            "h-14",            // header height
            "gap-8",           // content rhythm
            "min-h-screen",    // full-height page shell
            "pt-6",
            "p-5",
            "mt-1",
            "py-10",
            "py-16",
            "max-w-4xl",
            "text-2xl",
            "text-4xl",
            "text-5xl",
            "grid-cols-2",
            "grid-cols-3",
            "grid-cols-5",
            "col-span-1",
            "col-span-2",
            "col-span-3",
            "cursor-pointer",
            "underline",
            "tracking-wide",
            "items-baseline",
            "gap-0.5",
            "w-16",
            "w-80",
            "text-foreground", // theme-derived
        ] {
            assert!(
                classes.iter().any(|c| c == needed),
                "utility surface is missing {needed}, which real states use"
            );
        }
    }

    #[test]
    fn negatable_expansions_emit_both_signs_but_not_negative_auto() {
        let classes = expanded_classes(&[]);
        assert!(classes.iter().any(|c| c == "-mt-4"));
        assert!(classes.iter().any(|c| c == "mx-auto"));
        assert!(
            !classes.iter().any(|c| c == "-mx-auto"),
            "negative auto is not a Tailwind utility"
        );
    }

    #[test]
    fn theme_colors_are_harvested_from_a_v4_theme_block() {
        let css = r#"
            @theme inline {
              --color-background: var(--background);
              --color-muted-foreground: var(--muted-foreground);
              --font-sans: var(--font-sans);
              --radius-sm: calc(var(--radius) * 0.6);
            }
        "#;
        let names = theme_color_names(css);
        assert_eq!(names, vec!["background", "muted-foreground"]);
    }

    #[test]
    fn theme_colors_cross_with_colour_prefixes() {
        let classes = expanded_classes(&["muted-foreground".to_string()]);
        assert!(classes.iter().any(|c| c == "text-muted-foreground"));
        assert!(classes.iter().any(|c| c == "bg-muted-foreground"));
        assert!(classes.iter().any(|c| c == "border-muted-foreground"));
    }

    #[test]
    fn directives_are_stable_across_calls() {
        // The generated CSS entry is content-hashed downstream; unstable
        // ordering would invalidate every cached build.
        let a = source_inline_directives(&["primary".to_string()]);
        let b = source_inline_directives(&["primary".to_string()]);
        assert_eq!(a, b);
    }
}
