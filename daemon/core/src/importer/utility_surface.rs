//! The canonical Tailwind utility surface for Statecraft states.
//!
//! # Why this exists
//!
//! Tailwind is JIT: it emits CSS only for classes it finds by scanning the
//! source globs it is given, and those globs cover the design system's own repo
//! and nothing else. A Statecraft state's JSX lives in Backend rather than on the
//! DS's disk, so Tailwind never sees it. Any utility the DS's own components do
//! not happen to use gets no CSS emitted at all, and the class silently does
//! nothing on the canvas.
//!
//! Measured on a real shadcn-flavoured DS before this fix: 40 of the 96
//! utilities used across one workspace's states were missing from the built
//! bundle, across 311 class-token instances. Those included `px-8` (page
//! padding), `text-foreground` (base text colour), `h-14` (header height) and
//! every `grid-cols-*` (so grids rendered as plain blocks).
//!
//! The fix is a safelist: tell Tailwind up front about the utilities a
//! designer might plausibly use, independent of what the repo scan finds.
//!
//! # Why a safelist rather than scanning the sync folder
//!
//! The daemon does have the states on disk in the sync folder, so pointing
//! `@source` there would work locally. It would not work in CI
//! (`statecraft publish`), which has no sync folder, so the design would render
//! correctly on the author's machine and break in the PR-review runner. A
//! safelist behaves identically in both paths.
//!
//! # Single source of truth
//!
//! [`SURFACE_JSON`] is `include_str!`-ed from `src/utils/tailwind/utilitySurface.json`,
//! which the editor's Properties inspector also reads as its candidate list when
//! probing the canvas for resolved values. One file feeds both, so the inspector
//! cannot offer a utility the build did not emit. That property holds by
//! construction, so no drift check is needed.
//!
//! # What it costs
//!
//! Measured against a real design system (Tailwind v4.3.3, 31 theme
//! colours harvested), building the real entry with and without the safelist:
//!
//! | | rules | raw | gzip |
//! |---|---|---|---|
//! | without | 1 750 | 218 KB | 29.8 KB |
//! | with | 4 983 | 436 KB | 54.7 KB |
//!
//! So roughly +25 KB gzipped, and utility coverage of that workspace's states
//! goes from 58/96 to 96/96. No rule is lost or altered; the output is strictly
//! additive, verified by diffing selector-to-declaration maps between the two
//! builds, where `:root` gains theme variables and drops none.
//!
//! Of that, the built-in colour palette (`defaultPalette*`, ~726 classes)
//! accounts for ~7.8 KB gzipped and is not used by any state in any workspace
//! today, since they all reach for semantic theme tokens instead. It is kept as
//! insurance for a design system with no semantic palette of its own, where
//! `bg-blue-500` is the natural thing to write. If bundle size becomes the
//! binding constraint, that is the first block to reconsider.
//!
//! # What it costs on UnoCSS
//!
//! The same surface feeds UnoCSS since issue #267, where a state's utilities
//! were as dead as they had been on Tailwind before this module existed.
//! Measured on a minimal UnoCSS design system (one component using two
//! utilities, `presetWind3` + `presetIcons`), building the same manifest with
//! the CLI before and after:
//!
//! | | raw | gzip | `px-8` | `i-mdi:server` |
//! |---|---|---|---|---|
//! | without | 2 174 B | 426 B | absent | absent |
//! | with | 141 869 B | 21 788 B | present | present |
//!
//! ~21 KB gzipped, the same order as the Tailwind figure above. Without it a
//! state's utilities emit no CSS at all.
//!
//! Re-measure after editing the surface with:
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
/// UnoCSS is JIT for the same reason Tailwind is, and its default preset
/// speaks a near-Tailwind vocabulary, so a state's `px-8` was as dead on an
/// UnoCSS design system as it was on a Tailwind one before this module
/// existed. The surface is shared verbatim rather than forked: an entry that
/// UnoCSS has no rule for simply produces nothing, which costs one unused
/// safelist line and never fails a build.
///
/// `extra` carries the classes only the manifest knows about: the author's
/// `unocss.build.safelist:` plus icon tokens harvested from `components[].snippet`.
/// Icon utilities cannot come from the surface: `presetIcons` resolves
/// `i-mdi:server` against an installed `@iconify-json/<collection>`, so the set
/// is unbounded and collection-dependent, and only the design system's author
/// knows which ones their palette offers.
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
