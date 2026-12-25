use super::*;

/// Every non-fatal finding about a finished bundle's styling (issue #256).
///
/// The four CSS checks that came before this one hard-fail, and all were
/// written against a build that broke. These cover a different case: the build
/// worked exactly as configured and the configuration was wrong. Five of the
/// six repos in the Vue batch that shipped no usable styling had a manifest
/// error rather than a broken build, so these warn instead of refusing the
/// publish.
///
/// Everything here reads only the bytes handed to it. Nothing knows what a
/// utility class means, which library emitted it, or what a token should
/// resolve to. There is deliberately no table of "real" class names or
/// "expected" tokens, because one would be wrong for the first design system
/// that customises its theme (`ARCHITECTURE.md`).
///
/// Public so `cargo run -p statecraft-sync-core --example scan_bundle_warnings
/// -- <bundle.js> [bundle.css]` can run these checks against a bundle on disk.
/// Use it to set and re-check the thresholds below, as with
/// `dump_utility_surface`.
pub fn scan_css_warnings(
    js: &[u8],
    css: Option<&[u8]>,
    runtime_css_in_js: bool,
) -> Vec<BuildWarning> {
    let mut warnings: Vec<BuildWarning> = Vec::new();
    match css {
        None => {
            // Zero bytes. `_status.md` has said this since long before #256,
            // but only after a publish, off the row's `cssBytes`, so a CLI run
            // and a CI job both saw `status: buildonly_ok` with an empty
            // `warnings` array and nothing else. Two of the six repos in the
            // batch shipped exactly this.
            if !runtime_css_in_js {
                warnings.push(BuildWarning::new(
                    "css_empty",
                    "The build emitted no CSS at all, so every component will render with \
                     browser default styling. If this design system's styling lives in a \
                     global stylesheet the entry never imports, name it in the top-level \
                     `cssEngineImports:` key (a repo-relative path, alongside `cssEngine:` \
                     rather than inside `build:` — it is prepended to the entry regardless of \
                     whether `cssEngine:` is set) or import it from a `build.frameSource:` \
                     wrapper. If it comes from a utility framework, declare `tailwind.build:` \
                     or `unocss.build:`. This warning does not fire for a runtime CSS-in-JS \
                     engine, where 0 bytes is correct.",
                ));
            }
        }
        Some(css) => {
            if let Some(w) = scan_undefined_custom_properties(css) {
                warnings.push(w);
            }
            if let Some(w) = scan_class_coverage(js, css) {
                warnings.push(w);
            }
        }
    }
    warnings
}

/// Families the frame supplies unconditionally, so a bundle that names one of
/// them is not missing anything.
///
/// Mirrors `FONT_LINKS` in `src/components/frameHost/buildFrameSrcdoc.ts` (and
/// its hand-synced twin in `buildVueFrameSrcdoc.ts`), which links Fontshare
/// Switzer plus Google's Inter and JetBrains Mono into every frame head. This
/// is a real cross-language coupling and the only tabulated list in the check:
/// if that constant changes, change this one.
pub(super) const FRAME_SUPPLIED_FAMILIES: &[&str] = &["inter", "jetbrains mono", "switzer"];

/// Family names that are not a request for a downloadable face: CSS generic
/// families, the system-font stack, and the CSS-wide keywords.
pub(super) const GENERIC_FAMILIES: &[&str] = &[
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "math",
    "emoji",
    "fangsong",
    "-apple-system",
    "blinkmacsystemfont",
    "inherit",
    "initial",
    "unset",
    "revert",
    "revert-layer",
    "none",
    "auto",
];

/// Tokens that can precede the family list inside a `font:` shorthand, plus the
/// system-font keywords that stand in for a whole shorthand and name no family.
pub(super) const FONT_SHORTHAND_NON_FAMILY: &[&str] = &[
    "normal",
    "italic",
    "oblique",
    "small-caps",
    "all-small-caps",
    "petite-caps",
    "all-petite-caps",
    "unicase",
    "titling-caps",
    "bold",
    "bolder",
    "lighter",
    "ultra-condensed",
    "extra-condensed",
    "condensed",
    "semi-condensed",
    "semi-expanded",
    "expanded",
    "extra-expanded",
    "ultra-expanded",
    "caption",
    "icon",
    "menu",
    "message-box",
    "small-caption",
    "status-bar",
];

/// The bundle asks for a font face that nothing in the bundle declares.
///
/// Issue #267. Three repos in the Vue sweep built green, mounted their
/// components and lost every icon: `<VaIcon name="paid" />` rendered the word
/// "paid", KonomiTV's sidebar icons were simply absent. In each case the
/// design system's package ships the components and the host app ships the
/// glyphs. KonomiTV declares `@font-face { font-family: 'Material Design
/// Icons' }` in its own `index.html`, against a file in `public/`, and neither
/// of those is anything a bundle can see.
///
/// Icon fonts are where this is most visible, because the fallback is a
/// ligature name or a blank rather than a different-looking word. A text face
/// fails the same way, so the check measures the general shape and
/// carries no list of known icon families; one would be wrong the moment
/// somebody ships a face we have not heard of.
///
/// The check measures rather than parses: `@font-face` blocks give the
/// declared set, every other `font-family:` declaration and every `font:`
/// shorthand gives the used set, and the report is used-minus-declared minus
/// the families the frame supplies anyway minus the ones the manifest
/// declares out-of-band in `fonts:`.
///
/// The `font:` shorthand is not optional. Vuetify's rule is
/// `.mdi:before { font: normal normal normal 24px/1 "Material Design Icons"; }`,
/// so a `font-family:`-only scan is silent on the flagship repo of the issue.
pub fn scan_missing_font_faces(
    css: &[u8],
    repo_root: &Path,
    manifest_font_families: &[String],
    has_stylesheets: bool,
) -> Option<BuildWarning> {
    let css = std::str::from_utf8(css).ok()?;
    let face_ranges = font_face_ranges(css);
    let declared = declared_font_families(css, &face_ranges);

    let mut supplied: BTreeSet<String> = declared;
    supplied.extend(FRAME_SUPPLIED_FAMILIES.iter().map(|s| s.to_string()));
    supplied.extend(
        manifest_font_families
            .iter()
            .map(|f| normalise_family(f))
            .filter(|f| !f.is_empty()),
    );

    let mut missing: BTreeSet<String> = BTreeSet::new();
    for family in used_font_families(css, &face_ranges) {
        let key = normalise_family(&family);
        if key.is_empty() || supplied.contains(&key) {
            continue;
        }
        missing.insert(family);
    }
    if missing.is_empty() {
        return None;
    }
    // Issue #303. A family the bundle does not carry is only a defect if the
    // repo has one to carry: daily.dev loads no webfont anywhere, so our bundle
    // already behaves exactly as its product does.
    if !repo_ships_a_webfont(repo_root) {
        return None;
    }

    let named: Vec<String> = missing.iter().take(MISSING_FONT_REPORT_MAX).cloned().collect();
    let more = missing.len().saturating_sub(named.len());
    let list = if more > 0 {
        format!("{}, +{more} more", named.join(", "))
    } else {
        named.join(", ")
    };
    let stylesheets_note = if has_stylesheets {
        " One of your `stylesheets:` entries may already supply these; the build \
         cannot see inside an external stylesheet, so check before acting."
    } else {
        ""
    };
    Some(BuildWarning::new(
        "font_family_not_bundled",
        format!(
            "The CSS asks for {} font famil{} that no `@font-face` in the bundle declares: {list}. \
             The app that owns this repo usually loads these itself — in its own `index.html`, or \
             from a file in `public/` — and neither travels with a bundle, so the text falls back \
             to a system face and an ICON font degrades to its ligature name or to nothing at all. \
             Two fixes: `import` the font's own stylesheet from `build.entrySource:` (a package \
             like `@mdi/font` — the build inlines the face, so it is self-contained), or declare \
             the family in the manifest's top-level `fonts:` block against a full URL.{stylesheets_note}",
            missing.len(),
            if missing.len() == 1 { "y" } else { "ies" },
        ),
    ))
}

/// Does this repo load a webfont anywhere?
///
/// Issue #303. `dailydotdev/apps` fires `font_family_not_bundled` on
/// `Helvetica Neue`, `Fira Code` and `Source Serif Pro` — real named faces, so
/// the generic-family filter cannot reach them and the "entirely generic list"
/// fix the issue proposed would not have worked. But daily.dev loads **no**
/// webfont at all: no `next/font`, no `@font-face`, nothing under `public/`.
/// Those families are a system stack in its `tailwind.config.ts`, so our bundle
/// already behaves exactly as the product does, and acting on the warning —
/// adding a `fonts:` URL — would make our frames differ FROM the product they
/// exist to reproduce.
///
/// So the question is not "does the bundle carry this family" but "does the
/// **repo** have a webfont the bundle failed to bring". A repo with none is not
/// short of anything.
///
/// **Deliberately a repo-wide boolean rather than a per-family test.** The
/// per-family question needs a name match across `@font-face` blocks, font
/// filenames and `next/font` call arguments, and each of those three is its own
/// heuristic with its own false-negative mode — a `@font-face` built by string
/// concatenation, a file called `subset-var.woff2`, a `localFont({ src })`. A
/// wrong "the repo does not supply it" would silence a true warning, which is
/// the expensive direction. The boolean is decidable from file extensions and
/// two substrings, and it answers the case measured.
///
/// Costs one bounded walk per build, and only when a family is already missing
/// — i.e. never on a healthy design system.
pub(super) fn repo_ships_a_webfont(repo_root: &Path) -> bool {
    const FONT_EXTS: &[&str] = &["woff2", "woff", "ttf", "otf", "eot"];
    const MAX_ENTRIES: usize = 200_000;
    let mut seen = 0usize;
    let mut stack = vec![repo_root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_ENTRIES {
                // Ran out of budget without an answer. Say yes, so the warning
                // still fires: a missed suppression costs a false warning, a
                // wrong suppression costs the true one.
                return true;
            }
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                if crate::workspace_watcher::IGNORED_DIR_NAMES.contains(&name.as_ref()) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| FONT_EXTS.contains(&e.to_ascii_lowercase().as_str()))
                .unwrap_or(false)
            {
                return true;
            }
            // A repo can load a face without shipping the file: an `@font-face`
            // pointing at a CDN, or Next's font loader. Both are decisive and
            // neither leaves a font file behind.
            if matches!(
                path.extension().and_then(|e| e.to_str()),
                Some("css" | "scss" | "sass" | "less" | "styl" | "ts" | "tsx" | "js" | "jsx" | "vue" | "svelte" | "html")
            ) {
                let Ok(text) = std::fs::read_to_string(&path) else {
                    continue;
                };
                if text.contains("@font-face") || text.contains("next/font") {
                    return true;
                }
            }
        }
    }
    false
}

/// At most this many family names in one warning message, enough to name the
/// fault without enumerating a webfont-heavy theme's whole stack.
pub(super) const MISSING_FONT_REPORT_MAX: usize = 8;

/// Byte ranges of every `@font-face { ... }` block, so the two collectors below
/// can tell "this stylesheet declares the face" from "this stylesheet uses it".
pub(super) fn font_face_ranges(css: &str) -> Vec<(usize, usize)> {
    const NEEDLE: &str = "@font-face";
    let bytes = css.as_bytes();
    let mut out: Vec<(usize, usize)> = Vec::new();
    let mut from = 0;
    while let Some(rel) = css[from..].find(NEEDLE) {
        let at = from + rel;
        let Some(open_rel) = css[at..].find('{') else {
            break;
        };
        let open = at + open_rel;
        let mut depth = 0usize;
        let mut end = open;
        for (i, b) in bytes.iter().enumerate().skip(open) {
            match b {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = i;
                        break;
                    }
                }
                _ => {}
            }
        }
        out.push((at, end));
        from = end.max(at + NEEDLE.len());
    }
    out
}

pub(super) fn in_ranges(ranges: &[(usize, usize)], idx: usize) -> bool {
    ranges.iter().any(|(s, e)| idx >= *s && idx <= *e)
}

/// Families an `@font-face` in this stylesheet declares.
pub(super) fn declared_font_families(css: &str, face_ranges: &[(usize, usize)]) -> BTreeSet<String> {
    let mut out: BTreeSet<String> = BTreeSet::new();
    for (start, end) in face_ranges {
        for value in declaration_values(&css[*start..=*end], "font-family") {
            if let Some(first) = first_family(&value) {
                let key = normalise_family(&first);
                if !key.is_empty() {
                    out.insert(key);
                }
            }
        }
    }
    out
}

/// Families this stylesheet asks a renderer for, from both `font-family:` and
/// the `font:` shorthand, outside any `@font-face` block.
///
/// Only the first family of each list is collected. The rest of a stack is a
/// fallback by definition, so reporting `Helvetica` because a rule says
/// `font-family: Inter, Helvetica, sans-serif` would report something that is
/// working as designed.
pub(super) fn used_font_families(css: &str, face_ranges: &[(usize, usize)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (idx, value) in declaration_values_indexed(css, "font-family") {
        if in_ranges(face_ranges, idx) {
            continue;
        }
        if let Some(first) = first_family(&value) {
            out.push(first);
        }
    }
    for (idx, value) in declaration_values_indexed(css, "font") {
        if in_ranges(face_ranges, idx) {
            continue;
        }
        if let Some(list) = shorthand_family_list(&value) {
            if let Some(first) = first_family(list) {
                out.push(first);
            }
        }
    }
    out
}

/// The family list inside a `font:` shorthand value, or `None` when the
/// shorthand names no family (`font: menu`) or is a value we can't read.
pub(super) fn shorthand_family_list(value: &str) -> Option<&str> {
    let mut cursor = 0usize;
    let bytes = value.as_bytes();
    while cursor < value.len() {
        while cursor < value.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= value.len() {
            return None;
        }
        let rest = &value[cursor..];
        let token_end = rest
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(rest.len());
        let token = &rest[..token_end];
        let lowered = token.to_ascii_lowercase();
        // A size, or a size/line-height pair, is always the last token before
        // the family list, so anything numeric is skipped along with the
        // style/variant/weight/stretch keywords.
        let numeric = token
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit() || c == '.');
        if numeric || FONT_SHORTHAND_NON_FAMILY.contains(&lowered.as_str()) {
            cursor += token_end;
            continue;
        }
        return Some(rest);
    }
    None
}

/// The first family in a comma-separated list, unquoted and trimmed.
pub(super) fn first_family(value: &str) -> Option<String> {
    let raw = value.split(',').next()?.trim();
    // A CSS function, such as `var(--sans)` or Tailwind 4's
    // `--theme(--default-font-family, ...)` left in when Tailwind did not
    // run, can't be resolved by a text scan, and guessing would report a
    // fault that may not exist. Splitting on commas also cuts the function's
    // arguments apart, which printed names such as
    // `--theme(--default-font-family`. A name starting with `--` is a custom
    // property, never a family.
    if raw.is_empty() || raw.contains('(') || raw.starts_with("--") {
        return None;
    }
    let unquoted = raw
        .trim_matches(|c| c == '"' || c == '\'')
        .trim()
        .to_string();
    if unquoted.is_empty() {
        None
    } else {
        Some(unquoted)
    }
}

/// Lower-cased, whitespace-collapsed family name. `"Material Design Icons"` and
/// `Material  Design  Icons` are the same face.
pub(super) fn normalise_family(family: &str) -> String {
    let lowered = family
        .trim_matches(|c| c == '"' || c == '\'')
        .trim()
        .to_ascii_lowercase();
    let collapsed = lowered.split_whitespace().collect::<Vec<_>>().join(" ");
    if GENERIC_FAMILIES.contains(&collapsed.as_str()) {
        return String::new();
    }
    collapsed
}

/// Every value of `prop:` in the stylesheet, with the byte offset of the
/// property name so the caller can ask whether it sits inside an `@font-face`.
///
/// Property matching is word-bounded on the left, so the `font` pass does not
/// match `font-family` and neither pass matches `--my-font`.
pub(super) fn declaration_values_indexed(css: &str, prop: &str) -> Vec<(usize, String)> {
    let bytes = css.as_bytes();
    let mut out: Vec<(usize, String)> = Vec::new();
    let mut from = 0;
    while let Some(rel) = css[from..].find(prop) {
        let at = from + rel;
        from = at + prop.len();
        // Left boundary: the byte before must not continue an identifier.
        if at > 0 {
            let prev = bytes[at - 1];
            if prev.is_ascii_alphanumeric() || prev == b'-' || prev == b'_' {
                continue;
            }
        }
        // Right boundary: optional whitespace, then a colon.
        let mut cursor = at + prop.len();
        while cursor < css.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= css.len() || bytes[cursor] != b':' {
            continue;
        }
        cursor += 1;
        let rest = &css[cursor..];
        let end = rest
            .find([';', '}'])
            .unwrap_or(rest.len());
        // `!important` is part of the declaration rather than of the family
        // list. Left on, `font-family: monospace!important` reads as a face
        // called `monospace!important` and defeats the generic-family filter.
        let value = rest[..end].trim();
        let value = match value.to_ascii_lowercase().rfind("!important") {
            Some(cut) => value[..cut].trim_end(),
            None => value,
        };
        out.push((at, value.to_string()));
    }
    out
}

pub(super) fn declaration_values(css: &str, prop: &str) -> Vec<String> {
    declaration_values_indexed(css, prop)
        .into_iter()
        .map(|(_, v)| v)
        .collect()
}

/// The checks that need the manifest as well as the artifact.
///
/// `scan_css_warnings` and friends run inside `build_live_bundle`, which only
/// has bytes. These need to know what the manifest declares (a family in
/// `fonts:`, an icon component in `scope:`, whether `scope:` names anything at
/// all), so they run at the call site instead, and live here so the CI publish
/// path and the daemon's build loop cannot drift on which warnings a build
/// produces.
pub fn scan_manifest_aware_warnings(
    js: &[u8],
    css: Option<&[u8]>,
    // Needed by `scan_missing_font_faces` to ask whether the repo has a
    // webfont at all before blaming the bundle for not carrying one (#303).
    repo_root: &Path,
    // The bundle's entry, so `scan_dropped_css_imports` can find the package
    // whose `sideEffects` field governs the barrel (#302).
    entry_abs: &Path,
    entry_source: Option<&str>,
    scope_names: &[String],
    scope_namespace: Option<&str>,
    bundle_exports: &[String],
    manifest_font_families: &[String],
    manifest_has_stylesheets: bool,
) -> Vec<BuildWarning> {
    let mut out: Vec<BuildWarning> = Vec::new();
    if let Some(w) = scan_scope_empty(scope_names, scope_namespace, bundle_exports) {
        out.push(w);
    }
    if let Some(css) = css {
        if let Some(w) = scan_missing_font_faces(
            css,
            repo_root,
            manifest_font_families,
            manifest_has_stylesheets,
        ) {
            out.push(w);
        }
    }
    if let Some(w) = scan_missing_icon_source(
        js,
        css,
        scope_names,
        !manifest_font_families.is_empty() || manifest_has_stylesheets,
    ) {
        out.push(w);
    }
    if let Some(css) = css {
        if let Some(w) = scan_dropped_css_imports(css, repo_root, entry_abs, entry_source) {
            out.push(w);
        }
    }
    out
}

/// A stylesheet the design system imports that did not reach the bundle.
///
/// Issue #302. A package declaring `"sideEffects": false` — or a list that
/// excludes the extension of the importing module — tells the bundler its
/// modules can be dropped when nothing imports a binding from them. A module
/// whose only statement is a CSS import has no bindings, so rollup drops it,
/// and the design system's stylesheet goes with it. The build is green, the
/// bundle is valid, and the styling is absent.
///
/// Hit twice in one session. `sumup-oss/circuit-ui` declares
/// `"sideEffects": false` on `packages/circuit-ui`, so `import
/// './styles/base.css'` at the top of the library's own barrel was dropped —
/// and with it the global `box-sizing` reset, so every padded input rendered
/// wider than its container. `mondaycom/vibe`'s `style-imports.ts` is a `.ts`
/// file whose entire contents are one CSS import, and that package's
/// `sideEffects` list covers `*.scss` / `*.css` but not `.ts`: 116 of the
/// bundle's 148 custom properties went undeclared.
///
/// `css_empty` cannot see either, because it fires only at ZERO bytes and in
/// both cases the component CSS survived — only the global sheet vanished.
///
/// **The evidence is direct rather than a proxy.** Read the stylesheet the
/// author imported, take its declarations, and ask whether any of them reached
/// the output. Declarations rather than selectors because a minifier rewrites
/// `*::before` to `*:before` but never `box-sizing:inherit`. A file whose every
/// declaration is missing was dropped; there is no threshold to tune and no
/// list of known-bad packages to go stale.
///
/// **Not fixed in the generated config, and that was measured.** Marking the
/// resolved CSS module `moduleSideEffects: true` from a `resolveId` hook is the
/// obvious lever and is a complete no-op: the emitted CSS is byte-identical
/// with and without it, because the decision is made about the IMPORTING
/// module's package before the CSS id is ever resolved. The remaining lever is
/// `treeshake.moduleSideEffects` as a function, which ignores every package's
/// `sideEffects` field wholesale and so turns tree-shaking off for the entire
/// bundle. The author's fix is one line — import the stylesheet explicitly from
/// `build.entrySource:` — so this reports rather than repairs.
pub fn scan_dropped_css_imports_for_test(
    css: &[u8],
    repo_root: &Path,
    entry_abs: &Path,
    entry_source: Option<&str>,
) -> Option<BuildWarning> {
    scan_dropped_css_imports(css, repo_root, entry_abs, entry_source)
}

pub(super) fn scan_dropped_css_imports(
    css: &[u8],
    repo_root: &Path,
    entry_abs: &Path,
    entry_source: Option<&str>,
) -> Option<BuildWarning> {
    let emitted = std::str::from_utf8(css).ok()?;
    let emitted_flat: String = emitted.chars().filter(|c| !c.is_whitespace()).collect();
    let emitted_flat = emitted_flat.to_ascii_lowercase();

    for pkg_dir in entry_packages(repo_root, entry_abs, entry_source) {
        if !package_permits_dropping(&pkg_dir) {
            continue;
        }
        for (importer, spec) in css_only_imports(&pkg_dir) {
            let sheet = importer.parent().unwrap_or(&pkg_dir).join(&spec);
            let Ok(text) = std::fs::read_to_string(&sheet) else {
                continue;
            };
            let decls = css_declaration_fingerprints(&text);
            // Too few declarations to be sure the absence means anything: a
            // one-rule file can legitimately be overridden away.
            if decls.len() < MIN_CSS_FINGERPRINTS {
                continue;
            }
            // A stylesheet that reached the output contributes EVERY one of
            // its declarations, so the rule is "not all present" rather than a
            // tuned percentage. Measured on the two circuit-ui builds: 16/16
            // when the sheet is included, 10/16 when it is dropped — the
            // survivors being declarations other rules happen to share, which
            // is exactly why "none present" (the first version) never fired.
            let present = decls
                .iter()
                .filter(|d| emitted_flat.contains(d.as_str()))
                .count();
            if present == decls.len() {
                continue;
            }
            let rel = sheet.strip_prefix(repo_root).unwrap_or(&sheet);
            let pkg_rel = pkg_dir.strip_prefix(repo_root).unwrap_or(&pkg_dir);
            return Some(BuildWarning::new(
                "css_import_dropped",
                format!(
                    "`{}` is imported for its side effects, but only {} of its {} \
                     declarations reached the bundle — so it was dropped and the styling it \
                     carries is absent. `{}/package.json` declares a `sideEffects` field that \
                     does not cover the importing module, which tells the bundler a module \
                     with no exported bindings can be removed, and a CSS-only import has \
                     none. The build is green and the bundle is valid, so nothing else \
                     reports this. Import the stylesheet explicitly from `build.entrySource:` \
                     instead — an import in the synthesised entry sits outside that package \
                     and is never dropped.",
                    rel.display(),
                    present,
                    decls.len(),
                    pkg_rel.display(),
                ),
            ));
        }
    }
    None
}

/// How many distinct declarations a stylesheet must carry before its total
/// absence is evidence of anything. Below this a file can plausibly have been
/// overridden or deduplicated away.
pub(super) const MIN_CSS_FINGERPRINTS: usize = 3;

/// The package(s) the bundle's entry reaches into.
///
/// **This restriction is the whole of what makes the check shippable, and it
/// was measured rather than reasoned.** Scanning every tree-shaking package in
/// the repo fires on five healthy bundles for every broken one: a monorepo is
/// full of stylesheets our bundle legitimately never pulls in, and their
/// absence from the output is correct. Measured over 42 real repo+bundle pairs
/// — `vue-vben-admin` alone contributed four (a tailwind theme, two tiptap
/// sheets, a vxe-table sheet), and daily.dev one (`iubenda.css`, in a package
/// the bundle does not touch).
///
/// The package that governs the barrel is the one the entry lives in, and that
/// is knowable from the manifest with no module graph: `build.entry` is a path,
/// and `build.entrySource` names its targets in `from '…'` clauses. Restricted
/// this way the same corpus gives **1 fire across 42 bundles**, and it is the
/// broken build.
pub(super) fn entry_packages(repo_root: &Path, entry_abs: &Path, entry_source: Option<&str>) -> Vec<PathBuf> {
    let mut targets: Vec<PathBuf> = Vec::new();
    match entry_source {
        Some(src) => {
            // `export * from './packages/circuit-ui/index'` and friends. Paths
            // in an inline entry are written relative to the repo root.
            for span in js_lex::scan(src) {
                if !span.is_literal() {
                    continue;
                }
                let spec = span.inner(src);
                if spec.starts_with("./") || spec.starts_with("../") {
                    targets.push(repo_root.join(spec));
                }
            }
        }
        None => targets.push(entry_abs.to_path_buf()),
    }
    let mut out: Vec<PathBuf> = Vec::new();
    for target in targets {
        if let Some(pkg) = owning_package(repo_root, &target) {
            if !out.contains(&pkg) {
                out.push(pkg);
            }
        }
    }
    out
}

/// Nearest ancestor of `path`, at or below `repo_root`, holding a
/// `package.json`.
pub(super) fn owning_package(repo_root: &Path, path: &Path) -> Option<PathBuf> {
    let mut dir = path.parent()?.to_path_buf();
    loop {
        if dir.join("package.json").is_file() {
            return Some(dir);
        }
        if dir == repo_root {
            return None;
        }
        dir = dir.parent()?.to_path_buf();
        if !dir.starts_with(repo_root) {
            return None;
        }
    }
}

/// Does this package's `sideEffects` field let the bundler drop a module whose
/// only statement is a CSS import?
///
/// `false` is the flagship. A LIST also counts when it names only stylesheets:
/// `mondaycom/vibe` lists `*.scss` / `*.css`, and the module that was dropped is
/// a `.ts` file whose only statement is a CSS import — so the list was accurate
/// and still wrong. A list naming any JS/TS glob makes no such promise.
pub(super) fn package_permits_dropping(pkg_dir: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(pkg_dir.join("package.json")) else {
        return false;
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    match v.get("sideEffects") {
        Some(serde_json::Value::Bool(false)) => true,
        Some(serde_json::Value::Array(globs)) => !globs.iter().any(|g| {
            g.as_str()
                .map(|g| {
                    let g = g.to_ascii_lowercase();
                    g == "*"
                        || g.ends_with(".js")
                        || g.ends_with(".ts")
                        || g.ends_with(".jsx")
                        || g.ends_with(".tsx")
                        || g.ends_with(".mjs")
                        || g.ends_with(".cjs")
                        || g.ends_with(".vue")
                })
                .unwrap_or(false)
        }),
        // Absent or `true`: the package makes no claim, so nothing is dropped
        // on its account.
        _ => false,
    }
}

/// Side-effect-only stylesheet imports inside a package: `(importing file,
/// relative specifier)`.
pub(super) fn css_only_imports(pkg_dir: &Path) -> Vec<(PathBuf, String)> {
    const MAX_FILES: usize = 4_000;
    const SOURCE_EXTS: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs", "vue"];
    let mut out: Vec<(PathBuf, String)> = Vec::new();
    let mut seen = 0usize;
    let mut stack = vec![pkg_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if seen >= MAX_FILES {
                return out;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let path = entry.path();
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                if crate::workspace_watcher::IGNORED_DIR_NAMES.contains(&name.as_ref())
                    || name.starts_with('.')
                {
                    continue;
                }
                stack.push(path);
                continue;
            }
            let is_source = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| SOURCE_EXTS.contains(&e))
                .unwrap_or(false);
            if !is_source {
                continue;
            }
            seen += 1;
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            for spec in side_effect_css_specifiers(&text) {
                out.push((path.clone(), spec));
            }
        }
    }
    out
}

/// Relative stylesheet specifiers imported purely for their side effects.
///
/// Only the bare `import '<path>'` form: a specifier with a binding
/// (`import styles from './x.module.css'`) is never dropped, because something
/// references it.
pub(super) fn side_effect_css_specifiers(source: &str) -> Vec<String> {
    let code = js_lex::strip_comments_and_literals(source);
    let mut out: Vec<String> = Vec::new();
    let mut from = 0usize;
    while let Some(rel) = code[from..].find("import") {
        let at = from + rel;
        from = at + "import".len();
        if at > 0 && (code.as_bytes()[at - 1].is_ascii_alphanumeric() || code.as_bytes()[at - 1] == b'_') {
            continue;
        }
        // Whatever follows must be the literal directly — anything else means a
        // binding, a namespace, or a dynamic import.
        let rest_start = from;
        let trimmed_len = source[rest_start..]
            .find(|c: char| !c.is_whitespace())
            .unwrap_or(0);
        let lit_start = rest_start + trimmed_len;
        let Some(quote) = source[lit_start..].chars().next() else {
            continue;
        };
        if quote != '\'' && quote != '"' {
            continue;
        }
        let body_start = lit_start + quote.len_utf8();
        let Some(end_rel) = source[body_start..].find(quote) else {
            continue;
        };
        let spec = &source[body_start..body_start + end_rel];
        if (spec.starts_with("./") || spec.starts_with("../"))
            && matches!(
                spec.rsplit('.').next(),
                Some("css" | "scss" | "sass" | "less" | "styl" | "pcss" | "postcss")
            )
            // A CSS-module import always has a binding, so a bare one here is a
            // side-effect import of a module file — still dropped the same way,
            // but its class names are hashed and would not match the output.
            && !spec.contains(".module.")
        {
            out.push(spec.to_string());
        }
    }
    out
}

/// Whitespace-stripped `property:value` pairs from a stylesheet, as a
/// fingerprint that survives minification.
///
/// Declarations rather than selectors: a minifier rewrites `*::before` to
/// `*:before` and collapses rules, but it never rewrites `box-sizing:inherit`.
pub(super) fn css_declaration_fingerprints(css: &str) -> Vec<String> {
    const MAX: usize = 40;
    let mut out: Vec<String> = Vec::new();
    for block in css.split('{').skip(1) {
        let body = block.split('}').next().unwrap_or("");
        for decl in body.split(';') {
            let Some((prop, value)) = decl.split_once(':') else {
                continue;
            };
            let prop = prop.trim();
            let value = value.trim();
            // A nested at-rule body, a selector fragment, or an empty value.
            if prop.is_empty() || value.is_empty() || prop.contains(['{', '}', '@', ',', ' ']) {
                continue;
            }
            let flat: String = format!("{prop}:{value}")
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            let flat = flat.to_ascii_lowercase();
            if !out.contains(&flat) {
                out.push(flat);
            }
            if out.len() >= MAX {
                return out;
            }
        }
    }
    out
}

/// A bundle that exports components, and a manifest that exposes none of them.
///
/// Only the names in `scope:` (plus a `scopeNamespace` alias, which binds the
/// whole module) reach a state's render scope. A name the bundle merely
/// *exports* is a free variable at eval — a `ReferenceError` and a blank frame.
/// So an empty `scope:` on a bundle full of components means nothing renders,
/// and until this warning existed nothing said so: `live register` scaffolds
/// `scope: []`, the build succeeds, and `_status.md` reported a flat
/// `Status: **OK**` forever. `detect_catalog_incomplete` explicitly classified
/// that shape as "the catalog is fine", because it was written for the opposite
/// half-step (a populated `scope:` with an empty `components:`).
///
/// Three conditions, and all three are load-bearing:
///
///   - The bundle exports something that could be a component. A `kind: css`,
///     `kind: none` or token-only design system has no components to expose
///     and an empty `scope:` is correct for it. `extract_named_exports`
///     returning nothing also covers the case where the scan could not read
///     the bundle at all, where silence is the honest answer. It does no
///     component detection of its own, though — its own module doc names
///     `useToast`, `cn` and `buttonVariants` as things that leak into the
///     list — so a `kind: live` utility library with a deliberate `scope: []`
///     would otherwise be told "nothing renders" about a handful of helpers.
///     An initial capital is the whole filter: it is the JSX convention
///     rather than a component test, so it stays wrong only in the direction
///     that costs nothing (a `ThemeContext` still counts), and it can only
///     ever narrow what the 59-manifest measurement covered.
///   - `scope:` is empty. A short `scope:` is a curation decision, not an
///     omission, so there is no coverage ratio here and deliberately no
///     threshold to calibrate.
///   - No `scopeNamespace`. That alias binds the entire module under one name,
///     so `<Rk.Button>` resolves with `scope:` empty.
pub(super) fn scan_scope_empty(
    scope_names: &[String],
    scope_namespace: Option<&str>,
    bundle_exports: &[String],
) -> Option<BuildWarning> {
    if !scope_names.is_empty() || scope_namespace.is_some() {
        return None;
    }
    let candidates: Vec<&String> = bundle_exports
        .iter()
        .filter(|n| n.chars().next().is_some_and(|c| c.is_ascii_uppercase()))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    const PREVIEW: usize = 6;
    let preview = candidates
        .iter()
        .take(PREVIEW)
        .map(|n| format!("`{n}`"))
        .collect::<Vec<_>>()
        .join(", ");
    let more = if candidates.len() > PREVIEW {
        format!(", … and {} more", candidates.len() - PREVIEW)
    } else {
        String::new()
    };
    Some(BuildWarning::new(
        "scope_empty",
        format!(
            "The bundle exports {} name(s) that look like components, and the \
             manifest's `scope:` block is empty, so none of them can be used. \
             Only the names in `scope:` \
             (or a `scopeNamespace:` alias) reach a state's render scope — a name the \
             bundle merely exports is an undefined variable at render time, which is \
             a blank frame with a `ReferenceError` in the frame console. The build \
             itself is fine. Copy the components you want to expose into `scope:`; \
             the full list is written beside the YAML as \
             `_design-systems/<slug>.exports.txt`. Exports: {}{}.",
            candidates.len(),
            preview,
            more,
        ),
    ))
}

/// Whether a `scope:` name is an icon set, as opposed to a component that
/// merely contains an icon.
///
/// Asking whether the name contains "icon" is too broad. It fired on 9 of the
/// 10 design systems in the demo corpus that have such a component, because
/// `IconButton` is a button and `PriorityIcon` draws one specific glyph, and
/// neither has anything to do with a missing font.
///
/// Instead this matches a naming convention, measured across 324 `scope:` names
/// in 44 real manifests: an icon set is namespaced by its library's short
/// prefix (`VIcon` for Vuetify, `VaIcon` for Vuestic, `JIcon` for jellyfin,
/// `ElIcon` for Element Plus, `NIcon` for Naive UI, `QIcon` for Quasar) or is
/// bare `Icon`,
/// while an application component that uses an icon is described in words. On
/// that corpus the split is exact: all seven library icon components match and
/// both application components do not.
pub(super) fn names_an_icon_set(name: &str) -> bool {
    let Some(stem) = name.strip_suffix("Icon") else {
        return false;
    };
    // Bare `Icon`, or at most a three-letter capitalised library prefix.
    stem.is_empty()
        || (stem.len() <= 3
            && stem.starts_with(|c: char| c.is_ascii_uppercase())
            && stem.chars().skip(1).all(|c| c.is_ascii_lowercase()))
}

/// Below this many SVG path literals, a bundle is not shipping an inline-SVG
/// icon set.
///
/// Set by measurement against the one positive control available: the shadcn
/// built-in bundle, which ships lucide-react and carries 1,119. Every other
/// real bundle to hand (three dogfood design systems, vuestic, KonomiTV,
/// jellyfin) carries 0 to 3. The threshold sits an order of magnitude above
/// the noise and two below the signal.
///
/// The count cannot separate every case, because it rests on that one positive
/// artifact. Issue #271 found the gap: `vue3-carousel` draws its own four
/// chevrons and carries 4, while TeyvatGuide and demo-vuetify have no glyph
/// source and carry 3 apiece (Vuetify's own logo). No threshold separates
/// three from four, so this one stays where it is and
/// [`icon_component_draws_its_own_glyphs`] handles that case.
///
/// The count is still needed on its own: `art-design-pro` and `v3-admin-vite`
/// (371 literals) and `naive-ui-admin` (109) ship real inline icon sets whose
/// glyph modules sit 6–9 kB away from `ElIcon` / `NIcon`, too far for the
/// proximity check to see.
pub(super) const SVG_ICON_PATH_MIN: usize = 40;

/// How close a path literal has to sit to the icon component's binding before
/// we call the glyphs the component's own.
///
/// From issue #271: a bundle that owns its glyphs has path literals next to
/// the icon component, while one that expects a font from the host app has none
/// near it. Measured as the distance from the
/// nearest occurrence of the icon component's binding to the nearest path
/// literal, over every bundle on disk:
///
/// | bundle | icon | distance | correct verdict |
/// | --- | --- | --- | --- |
/// | `vue3-carousel` | `Icon` | **119** | draws its own |
/// | `demo-vuetify` | `VIcon` | 4,615 | no glyph source |
/// | `naive-ui-admin` | `NIcon` | 6,231 | (silenced by the count) |
/// | `v3-admin-vite` | `ElIcon` | 8,319 | (silenced by the count) |
/// | `art-design-pro` | `ElIcon` | 8,458 | (silenced by the count) |
/// | `TeyvatGuide` | `VIcon` | 81,104 | no glyph source |
///
/// 1 kB sits 8.6× above the one positive and 4.5× below the nearest bundle that
/// must keep firing. demo-vuetify's 4,615 is not its declaration but a
/// `VIcon: $e` entry in a components map, so the real margin is wider.
///
/// Like the count, this rests on a single positive control. Too wide a window
/// silences the warning, which returns us to the behaviour before #267.
pub(super) const ICON_GLYPH_PROXIMITY_BYTES: usize = 1024;

/// A design system exposes an icon component and the bundle carries nothing
/// for it to draw with.
///
/// Issue #267 proposed warning when "the emitted CSS declares `font-family`
/// for a known icon face with no matching `@font-face`". Measured against the
/// two repos the issue is about, that check cannot fire: neither bundle's CSS
/// names the icon face at all. Vuestic's CSS never says "Material Icons" and
/// KonomiTV's never says "Material Design Icons", because the class and the
/// face both live in a stylesheet the host app loads and the bundle never sees.
/// The gap is a total absence rather than a dangling reference, which is why
/// nothing caught it and why `font_family_not_bundled` does not catch it
/// either.
///
/// The trigger is therefore the manifest rather than the CSS: the design system
/// says it has an icon component, and the bundle shows no way to draw one. Four
/// glyph sources are checked, and any one of them silences this:
///
/// - an `@font-face` in the emitted CSS (the `@mdi/font` / `primeicons` route,
///   where the face is inlined into `bundle.css`);
/// - a top-level `fonts:` or `stylesheets:` entry in the manifest, which the
///   frame injects into the head;
/// - icon-preset output in the CSS (`--un-icon`, UnoCSS `presetIcons`);
/// - inline SVG, measured two ways in the JS: enough path literals anywhere to
///   be a set ([`SVG_ICON_PATH_MIN`]), or any path literal close enough to the
///   icon component's own binding to be its glyph
///   ([`ICON_GLYPH_PROXIMITY_BYTES`], issue #271).
///
/// The component test reads the design system's own `scope:` names rather than
/// a list of libraries whose icons we happen to know about, so `VaIcon`,
/// `VIcon` and `JIcon` all answer to it.
pub fn scan_missing_icon_source(
    js: &[u8],
    css: Option<&[u8]>,
    scope_names: &[String],
    manifest_declares_fonts: bool,
) -> Option<BuildWarning> {
    let icon_components: Vec<&String> = scope_names
        .iter()
        .filter(|n| names_an_icon_set(n))
        .collect();
    if icon_components.is_empty() {
        return None;
    }
    if manifest_declares_fonts {
        return None;
    }
    let css_text = css.and_then(|c| std::str::from_utf8(c).ok()).unwrap_or("");
    if css_text.contains("@font-face") || css_text.contains("--un-icon") {
        return None;
    }
    if css_declares_data_uri_glyphs(css_text) {
        return None;
    }
    if svg_path_literals(js) >= SVG_ICON_PATH_MIN {
        return None;
    }
    if icon_component_draws_its_own_glyphs(js, &icon_components) {
        return None;
    }

    let named: Vec<String> = icon_components
        .iter()
        .take(4)
        .map(|n| n.to_string())
        .collect();
    Some(BuildWarning::new(
        "icon_source_not_bundled",
        format!(
            "`scope:` exposes an icon component ({}) but the bundle carries nothing to draw a \
             glyph with — no `@font-face`, no icon-preset output, no inline SVG, and the manifest \
             declares no `fonts:` or `stylesheets:`. An icon library's package ships the component \
             and leaves the glyphs to the host app, which loads them in its own `index.html`; that \
             does not travel with a bundle, so every icon renders as its ligature name or as \
             nothing. Supply them one of three ways: `import` the icon package's CSS from \
             `build.entrySource:` (`@mdi/font/css/materialdesignicons.css` and friends — the build \
             inlines the face), declare the family in the manifest's `fonts:` block against a full \
             URL, or for an UnoCSS icon preset install the `@iconify-json/<collection>` via \
             `build.extraPackages:` and name the classes in `unocss.build.safelist:`. Ignore this \
             if the component renders an SVG it is passed rather than one it owns.",
            named.join(", "),
        ),
    ))
}

/// A fourth way to ship a glyph: an SVG encoded into a `data:` URI on a mask.
///
/// Issue #295. `frappe-ui`'s `iconPackPlugin` emits 196 `.lucide-*` utilities
/// whose `mask-image` is a percent-encoded `data:image/svg+xml`. The icons are
/// bundled and render correctly on the canvas, and the three routes above find
/// none of them — there is no `@font-face`, no UnoCSS preset output, and the
/// SVG is inside a URI rather than in a JS path literal.
///
/// Anchored to the three properties that can carry a glyph rather than scanning
/// the whole stylesheet for the substring. A `data:image/svg+xml` in a
/// `background` shorthand on one decorative rule is not an icon set, and a
/// blanket `contains` would take the check off for the whole design system on
/// the strength of it. No decoding: the property plus the media type is
/// decisive, which is what the issue measured.
pub(super) fn css_declares_data_uri_glyphs(css: &str) -> bool {
    const GLYPH_PROPS: &[&str] = &["mask-image", "-webkit-mask-image", "background-image"];
    GLYPH_PROPS.iter().any(|prop| {
        declaration_values(css, prop)
            .iter()
            .any(|v| v.contains("data:image/svg+xml") || value_names_svg_file(v))
    })
}

/// A `url(...)` whose path, before any query or fragment, ends in `.svg`.
/// Builds with the repo's own Vite keep SVGs of 4 KB or more as files, so a
/// glyph property can point at an `.svg` in the bundle's assets.
pub(super) fn value_names_svg_file(value: &str) -> bool {
    value.split("url(").skip(1).any(|rest| {
        let inner = rest.split(')').next().unwrap_or("");
        let inner = inner.trim().trim_matches(|c| c == '"' || c == '\'');
        let path = inner.split(['?', '#']).next().unwrap_or("");
        path.to_ascii_lowercase().ends_with(".svg")
    })
}

/// Count SVG path-data literals in the JS: `"M12 2a10..."`, the shape every
/// inline-SVG icon set is made of.
///
/// Returns a count rather than a boolean: three real bundles carry one or two
/// path strings incidentally (a spinner, a chevron) while an icon set carries a
/// thousand.
pub(super) fn svg_path_literals(js: &[u8]) -> usize {
    match std::str::from_utf8(js) {
        Ok(text) => svg_path_literal_offsets(text).len(),
        Err(_) => 0,
    }
}

/// Byte offsets of every SVG path-data literal, ascending.
///
/// This is the one definition of what a path literal is. Both the count and
/// the proximity hatch read it, so they cannot disagree about what they are
/// measuring.
pub(super) fn svg_path_literal_offsets(text: &str) -> Vec<usize> {
    let bytes = text.as_bytes();
    let mut out: Vec<usize> = Vec::new();
    let mut from = 0usize;
    // `"M` followed by a digit, a sign or a space is a moveto command opening a
    // path. Anchoring on the quote is what keeps prose ("Media", "M3 Max") out.
    while let Some(rel) = text[from..].find("\"M") {
        let at = from + rel;
        from = at + 2;
        let Some(next) = bytes.get(at + 2) else { break };
        if next.is_ascii_digit() || *next == b'-' || *next == b' ' || *next == b'.' {
            out.push(at);
        }
    }
    out
}

/// Whether the icon component ships the glyphs it draws, as opposed to
/// expecting a font the host app loads.
///
/// Issue #271. `vue3-carousel` exports its own `Icon`, four Material-style
/// chevrons and all, and the count hatch missed it by 36. Counting harder
/// cannot fix that: the two bundles that must keep firing carry 3 literals to
/// its 4. So this asks a different question instead: are the paths the icon
/// component's?
///
/// The bundle is one ESM file and its export map survives minification, so
/// `export { Fe as Icon }` maps the manifest's `scope:` name onto whatever the
/// bundler called the binding. Every whole-word occurrence of that binding is
/// then an anchor, and one path literal within [`ICON_GLYPH_PROXIMITY_BYTES`]
/// of any of them is enough. This looks at occurrences rather than the
/// declaration alone, because a mangled two-character name has no declaration
/// syntax we can recognise without parsing. The extra anchors only ever widen
/// the silence, which is the safe direction for a warn-only check.
pub(super) fn icon_component_draws_its_own_glyphs(js: &[u8], icon_components: &[&String]) -> bool {
    let Ok(text) = std::str::from_utf8(js) else {
        return false;
    };
    let offsets = svg_path_literal_offsets(text);
    if offsets.is_empty() {
        return false;
    }
    for name in icon_components {
        let binding = exported_binding(text, name).unwrap_or(name.as_str());
        for at in word_positions(text, binding) {
            // `offsets` is ascending, so the first literal that is not too far
            // before the anchor is the only one worth testing.
            let idx = offsets.partition_point(|p| p + ICON_GLYPH_PROXIMITY_BYTES < at);
            if let Some(p) = offsets.get(idx) {
                if *p <= at.saturating_add(ICON_GLYPH_PROXIMITY_BYTES) {
                    return true;
                }
            }
        }
    }
    false
}

/// The local name an ESM export map binds to `name`, from `X as <name>`.
///
/// Returns `None` when the bundle exports the name unmangled (`export { NIcon }`,
/// which is what naive-ui-admin does) or does not export it at all, in which
/// case the caller searches for the public name itself.
pub(super) fn exported_binding<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let needle = format!(" as {name}");
    let bytes = text.as_bytes();
    let mut from = 0usize;
    while let Some(rel) = text[from..].find(&needle) {
        let at = from + rel;
        from = at + needle.len();
        // `as IconButton` is not `as Icon`.
        if bytes.get(from).is_some_and(|b| is_ident_byte(*b)) {
            continue;
        }
        // Walk back over the local name. Nothing else can precede ` as `.
        let mut start = at;
        while start > 0 && is_ident_byte(bytes[start - 1]) {
            start -= 1;
        }
        if start < at {
            return Some(&text[start..at]);
        }
    }
    None
}

/// Byte offsets of `ident` where it is not part of a longer identifier.
pub(super) fn word_positions(text: &str, ident: &str) -> Vec<usize> {
    let bytes = text.as_bytes();
    let mut out: Vec<usize> = Vec::new();
    if ident.is_empty() {
        return out;
    }
    let mut from = 0usize;
    while let Some(rel) = text[from..].find(ident) {
        let at = from + rel;
        from = at + ident.len();
        let before_ok = at == 0 || !is_ident_byte(bytes[at - 1]);
        let after_ok = bytes.get(from).is_none_or(|b| !is_ident_byte(*b));
        if before_ok && after_ok {
            out.push(at);
        }
    }
    out
}

/// A byte that can appear inside a JS identifier: the word boundary every
/// scan in this module walks to.
pub(super) fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$')
}

/// The bundle default-imports an external whose pin exports no `default`.
///
/// Issue #262. `commonjsOptions.esmExternals` closed the door a CommonJS
/// dependency came through; this closes the one the repo's own source can walk
/// through, by writing `import Vue from 'vue'` where the pin has named exports
/// only. Both produce the same unloadable bundle.
///
/// This warns rather than fails even though the bundle it describes will not
/// load, for the same reason as every other check in this block: it reads
/// bytes, not semantics, and there is no parse behind it. A false positive that
/// refuses a working publish costs more than a warning on a broken one.
///
/// It anchors on the specifier and walks backwards, so the exclusions fall out
/// of the algorithm rather than being patched in one at a time: `import "vue"`
/// and `import("vue")` have no `from` before the quote; `export * from "vue"`
/// reaches no word-bounded `import`; and the walk is self-bounding, because an
/// import clause contains only identifier, brace, comma, star and whitespace
/// bytes, so it stops at the first `;`, quote, paren or operator.
///
/// Bounded to the leading `IMPORT_HEADER_SCAN_BYTES`. Measured: across 62 real
/// bundles on disk the last import statement ends at byte 1,229 (vuetify's
/// ~100-name `import { … } from "vue"` inside an 890 kB bundle), and every
/// other bundle is under 620. A whole-file scan also returns zero hits on all
/// 62, so the window is about cost rather than correctness. It also excludes a
/// docs component shipping a usage snippet like `` `import Vue from 'vue'` ``
/// as a string deep in the bundle, and it misses a design system with a 64 kB
/// import header.
///
/// Known false negative, left alone because rollup never emits it:
/// `import a /*c*/ from "vue"`, where the comment's `/` stops the walk.
pub(super) fn external_default_imports(js: &[u8]) -> Vec<&'static str> {
    /// 53× the largest import header observed across the 62-bundle corpus.
    const IMPORT_HEADER_SCAN_BYTES: usize = 65_536;

    /// Bytes that can legally appear in an import clause, i.e. between the
    /// `import` keyword and the `from`. Everything else (`.`, `(`, `)`, `;`,
    /// `/`, `:`, quotes, operators) terminates the backwards walk.
    fn allowed_clause_byte(b: u8) -> bool {
        b.is_ascii_alphanumeric()
            || matches!(b, b'_' | b'$' | b',' | b'{' | b'}' | b'*' | b' ' | b'\t' | b'\r' | b'\n')
    }

    /// True when the clause binds a default, i.e. carries a bare identifier
    /// outside the braces. `{ a, b }` and `* as ns` do not.
    fn has_default_binding(clause: &[u8]) -> bool {
        let mut flat: Vec<u8> = Vec::with_capacity(clause.len());
        let mut depth = 0usize;
        for &b in clause {
            match b {
                b'{' => depth += 1,
                b'}' => depth = depth.saturating_sub(1),
                _ if depth == 0 => flat.push(b),
                _ => {}
            }
        }
        flat.split(|&b| b == b',').any(|seg| {
            let s = trim_ascii(seg);
            !s.is_empty() && s[0] != b'*'
        })
    }

    fn trim_ascii(mut s: &[u8]) -> &[u8] {
        while let [f, rest @ ..] = s {
            if f.is_ascii_whitespace() { s = rest } else { break }
        }
        while let [rest @ .., l] = s {
            if l.is_ascii_whitespace() { s = rest } else { break }
        }
        s
    }

    fn find_from(hay: &[u8], needle: &[u8], start: usize) -> Option<usize> {
        if needle.len() > hay.len() { return None; }
        (start..=hay.len() - needle.len()).find(|&i| &hay[i..i + needle.len()] == needle)
    }

    let window = &js[..js.len().min(IMPORT_HEADER_SCAN_BYTES)];
    let mut hits: Vec<&'static str> = Vec::new();

    for spec in externals_without_default_export() {
        'spec: for quote in [b'"', b'\''] {
            // Quote-anchored on both sides, so `vue-router` and `my-vue` never
            // match `vue`.
            let mut needle: Vec<u8> = Vec::with_capacity(spec.len() + 2);
            needle.push(quote);
            needle.extend_from_slice(spec.as_bytes());
            needle.push(quote);

            let mut at = 0usize;
            while let Some(i) = find_from(window, &needle, at) {
                at = i + 1;

                // Walk back over whitespace to what precedes the specifier.
                let mut k = i;
                while k > 0 && window[k - 1].is_ascii_whitespace() { k -= 1; }
                // Must be a word-bounded `from`, which rejects
                // `import "vue"`, `import("vue")` and `x.import`.
                if k < 4 || &window[k - 4..k] != b"from" { continue; }
                if k >= 5 && is_ident_byte(window[k - 5]) { continue; }

                // Walk back across the clause. Self-bounding.
                let mut p = k - 4;
                while p > 0 && allowed_clause_byte(window[p - 1]) { p -= 1; }
                let region = &window[p..k - 4];

                // Rightmost word-bounded `import` in the region. Absent for
                // `export * from` / `export { x } from`, whose walk stopped at
                // the preceding statement's `;`.
                let mut idx = None;
                let mut s = 0usize;
                while let Some(j) = find_from(region, b"import", s) {
                    let left_ok = j == 0 || !is_ident_byte(region[j - 1]);
                    let right = j + 6;
                    let right_ok = right >= region.len() || !is_ident_byte(region[right]);
                    if left_ok && right_ok { idx = Some(j); }
                    s = j + 1;
                }
                let Some(idx) = idx else { continue };

                if has_default_binding(&region[idx + 6..]) {
                    hits.push(spec.as_str());
                    break 'spec;
                }
            }
        }
    }
    hits
}

/// `external_default_imports` as a `BuildWarning`. One warning listing every
/// specifier, so the code appears at most once in `_status.md`.
///
/// Public for `cargo run -p statecraft-sync-core --example
/// scan_bundle_warnings`, same reason `scan_css_warnings` is.
pub fn scan_external_default_imports(js: &[u8], overridden: &[String]) -> Option<BuildWarning> {
    // `EXTERNALS_WITHOUT_DEFAULT_EXPORT` is a claim about the URL the HOST
    // pins, not about the npm package — so it says nothing about a specifier
    // the design system re-pinned with `peers:`. Reporting one would be a
    // false warning on a correct override, on every build (issue #276). Same
    // reasoning as the bundle-load check's skip; the two must agree, because
    // they read the same two host-pin tables.
    let hits: Vec<&'static str> = external_default_imports(js)
        .into_iter()
        .filter(|spec| !overridden.iter().any(|o| o == spec))
        .collect();
    if hits.is_empty() {
        return None;
    }
    let names = hits
        .iter()
        .map(|s| format!("`{s}`"))
        .collect::<Vec<_>>()
        .join(", ");
    let (subject, verb, they) = if hits.len() == 1 {
        ("a package", "resolves", "It exports")
    } else {
        ("packages", "resolve", "They export")
    };
    Some(BuildWarning::new(
        "external_default_import",
        format!(
            "The bundle takes a default import from {names} — {subject} the canvas {verb} to \
             a module that exports no `default`. The canvas loads the bundle as an ES module, \
             so it fails at load with \"The requested module 'vue' does not provide an export \
             named 'default'\" and no component renders. {they} named bindings only. Find the \
             import — it is usually in the repo's own source — and make it a named import \
             (`import {{ ref }} from 'vue'`) or a namespace import \
             (`import * as vue from 'vue'`)."
        ),
    ))
}

/// The repo has a `public/` directory and the bundle does not carry it.
///
/// Issue #259. Until this landed, vite copied the whole tree into our `dist/`
/// and `collect_bundle_assets` uploaded every file: `BTMuli/TeyvatGuide` was
/// refused at 106.4 MB against a 40 MB cap while emitting 646 kB of code, and
/// the failure named a cause (external deps, syntax-highlighter grammars) that
/// could not be acted on. `build.copyPublicDir: false` fixes that, and this reports it.
///
/// This warns and never fails. Every vite app has a `public/` dir, so the repo
/// is not misconfigured and there is nothing to change in the manifest. The
/// warning exists because a green build gives no other sign that an
/// `<img src="/logo.svg">` in a component will not resolve on the canvas. It
/// never resolved: an absolute path resolves against the frame document rather
/// than the `/api/ds-assets/` base the file used to be uploaded under.
///
/// Uses `fs::metadata` only, reading no file content: TeyvatGuide's tree is
/// 8,735 files and this runs on every rebuild. The walk stops at `WALK_CAP`
/// entries and reports the count as a floor, since an exact figure adds nothing
/// to the message.
/// Escape a literal string for embedding in a JavaScript regex. Only the
/// metacharacters matter; the result is then JSON-encoded by the caller, which
/// handles the quoting and any backslashes this adds.
///
/// `/` is deliberately absent: it needs escaping only inside a `/…/` literal,
/// and the caller builds a `new RegExp("…")` from a string. Escaping it there
/// is harmless but spells the same path two ways in one pattern.
pub(super) fn regex_escape(literal: &str) -> String {
    let mut out = String::with_capacity(literal.len());
    for ch in literal.chars() {
        if "\\^$.|?*+()[]{}".contains(ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

pub(super) fn scan_skipped_public_dir(repo_root: &Path) -> Option<BuildWarning> {
    /// Enough to size any real `public/` tree; anything larger is reported as
    /// "at least".
    const WALK_CAP: usize = 20_000;

    let dir = repo_root.join("public");
    if !dir.is_dir() {
        return None;
    }

    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut stack = vec![dir];
    let mut truncated = false;
    while let Some(next) = stack.pop() {
        let Ok(entries) = fs::read_dir(&next) else {
            continue;
        };
        for entry in entries.flatten() {
            if files >= WALK_CAP {
                truncated = true;
                break;
            }
            let path = entry.path();
            match entry.file_type() {
                Ok(t) if t.is_dir() => stack.push(path),
                Ok(t) if t.is_file() => {
                    files += 1;
                    bytes += fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                }
                _ => {}
            }
        }
        if truncated {
            break;
        }
    }
    if files == 0 {
        return None;
    }

    let mb = bytes as f64 / (1024.0 * 1024.0);
    let count = if truncated {
        format!("at least {files}")
    } else {
        format!("{files}")
    };
    Some(BuildWarning::new(
        "public_dir_not_bundled",
        format!(
            "The repo's `public/` directory ({count} files, {mb:.1} MB) is not part of the \
             bundle. A file in there is served by your own app at an absolute path, and a \
             component that asks for one — `<img src=\"/logo.svg\">` — resolves it against the \
             canvas frame, not against the bundle, so it will not load. To use an image in a \
             design system, give it a full URL in the manifest's `assets:` block, or import it \
             from a component so the build emits it.",
        ),
    ))
}

/// How much of the emitted CSS's own `var(--x)` surface resolves to nothing.
///
/// This covers the `vikunja` shape from issue #256, which a class-coverage
/// check cannot catch. Its `<XButton>` rendered invisible rather than unstyled:
/// `.button` and `is-primary` were both in the bundle, with the full box model,
/// the uppercase bold text, the shadow rule, and
/// `background-color: var(--primary)`, where `--primary` is declared in
/// `src/styles/custom-properties/colors.scss`, which nothing imported. An
/// undefined `var()` with no fallback computes to nothing, so the rules applied
/// and the colour did not. Every class it referenced was defined, so a coverage
/// check would have called it healthy.
///
/// Reported as a ratio rather than a count, because some undefined properties
/// are correct: a runtime theme provider injects its own, such as PrimeVue's
/// Aura preset writing `--p-*` from `installFrame` and radix writing
/// `--radix-*` during layout. Measured across the six repos after their
/// manifests were fixed, that residue runs 5–7% of the referenced surface.
/// vikunja's was 62%.
///
/// Only references without a fallback count. `var(--x, 1rem)` is a deliberate
/// optional hook and is not a defect.
pub(super) fn scan_undefined_custom_properties(css: &[u8]) -> Option<BuildWarning> {
    let text = std::str::from_utf8(css).ok()?;
    let declared = collect_declared_custom_properties(text);
    // The two halves of the ratio use different sets. The denominator is every
    // property the stylesheet reads at all, since that is the surface being
    // asked about. The numerator counts only those read without a fallback,
    // since `var(--x, 1rem)` cannot render anything invisible. Dividing by the
    // no-fallback set instead put baserow's healthy build at 54%, the same
    // score as its broken one.
    let referenced = collect_referenced_custom_properties(text);
    let at_risk = collect_referenced_custom_properties_without_fallback(text);
    // A ratio over one or two samples is meaningless: elk's 170-byte broken
    // bundle referenced exactly one property and scored 100%. That build is
    // worth reporting, but the class-coverage check has the evidence for it.
    // Stay quiet until there is a surface to measure.
    if referenced.len() < UNDEFINED_CUSTOM_PROPERTY_MIN_REFS {
        return None;
    }
    let mut undefined: Vec<&str> = at_risk
        .iter()
        .filter(|name| !declared.contains(*name))
        .map(|s| s.as_str())
        .collect();
    if undefined.is_empty() {
        return None;
    }
    undefined.sort_unstable();
    let pct = (undefined.len() * 100) / referenced.len();
    // A third of the surface: above the 5–7% a runtime theme leaves behind and
    // below vikunja's 62%. The gap is wide, so the exact value does not matter
    // much.
    if pct < UNDEFINED_CUSTOM_PROPERTY_PCT_THRESHOLD {
        return None;
    }
    let sample: Vec<&str> = undefined.iter().take(8).copied().collect();
    Some(BuildWarning::new(
        "css_undefined_custom_properties",
        format!(
            "{}% of the CSS custom properties the bundle's own stylesheet references \
             ({} of {}) are declared nowhere in it, so they compute to nothing — a rule like \
             `background-color: var(--primary)` applies and paints no colour. Undefined: {}{}. \
             Usually the stylesheet that declares them is not part of the entry; name it in \
             the top-level `cssEngineImports:` key or import it from a `build.frameSource:` \
             wrapper. Ignore this if a provider installed via `build.frameInstall:` writes \
             them at runtime.",
            pct,
            undefined.len(),
            referenced.len(),
            sample.join(", "),
            if undefined.len() > sample.len() {
                format!(", +{} more", undefined.len() - sample.len())
            } else {
                String::new()
            },
        ),
    ))
}

/// See [`scan_undefined_custom_properties`]. A third of the referenced surface.
/// Measured: 5–7% on the healthy builds of five real repos (the residue a
/// runtime theme provider leaves), 61% on vikunja's invisible button.
pub(super) const UNDEFINED_CUSTOM_PROPERTY_PCT_THRESHOLD: usize = 33;

/// Fewest referenced properties worth computing a ratio over.
pub(super) const UNDEFINED_CUSTOM_PROPERTY_MIN_REFS: usize = 4;

/// Every `--name` given a value in the stylesheet, i.e. appearing as a
/// declaration property. Text-scanned rather than parsed: a custom property
/// can hold anything, including unbalanced braces inside a string, and a real
/// parser buys nothing a `--name` followed by `:` does not already give.
pub(super) fn collect_declared_custom_properties(css: &str) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let bytes = css.as_bytes();
    let mut i = 0;
    while let Some(rel) = css[i..].find("--") {
        let start = i + rel;
        // A declaration's property is preceded by `{`, `;`, whitespace or the
        // start of the file, never by an identifier character. That separates
        // `--x:` from `var(--x)` and from `foo--x:`.
        let ok_before = start == 0
            || !matches!(bytes[start - 1], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'(');
        let mut end = start + 2;
        while end < bytes.len()
            && matches!(bytes[end], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_')
        {
            end += 1;
        }
        if ok_before && end > start + 2 {
            // Skip whitespace, then require a colon.
            let mut j = end;
            while j < bytes.len() && (bytes[j] as char).is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b':' {
                out.insert(css[start..end].to_string());
            }
        }
        i = end.max(start + 2);
    }
    out
}

/// Every `--name` the stylesheet reads through `var()`, fallback or not. The
/// denominator: the size of the custom-property surface this stylesheet
/// depends on.
pub(super) fn collect_referenced_custom_properties(css: &str) -> std::collections::HashSet<String> {
    collect_var_refs(css, false)
}

/// Every `--name` read through `var()` with no fallback: the ones that
/// render nothing when undeclared. The numerator.
pub(super) fn collect_referenced_custom_properties_without_fallback(
    css: &str,
) -> std::collections::HashSet<String> {
    collect_var_refs(css, true)
}

/// Shared walk. `require_no_fallback` keeps only `var(--x)` and drops
/// `var(--x, …)`.
pub(super) fn collect_var_refs(css: &str, require_no_fallback: bool) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let bytes = css.as_bytes();
    let mut i = 0;
    while let Some(rel) = css[i..].find("var(") {
        let open = i + rel + 4;
        let mut j = open;
        while j < bytes.len() && (bytes[j] as char).is_ascii_whitespace() {
            j += 1;
        }
        let name_start = j;
        while j < bytes.len()
            && matches!(bytes[j], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_')
        {
            j += 1;
        }
        if css[name_start..j].starts_with("--") && j > name_start + 2 {
            let mut k = j;
            while k < bytes.len() && (bytes[k] as char).is_ascii_whitespace() {
                k += 1;
            }
            // `var(--x, fallback)` is a deliberate optional hook, so skip it.
            let has_fallback = !(k < bytes.len() && bytes[k] == b')');
            if !(require_no_fallback && has_fallback) {
                out.insert(css[name_start..j].to_string());
            }
        }
        i = open;
    }
    out
}

/// How many of the class names the bundle's own components apply are defined
/// by the bundle's own stylesheet.
///
/// The `elk` / `baserow` / `shadcn-nuxt-starter` shape from issue #256: the
/// components mount, every string is in the DOM, and the CSS that would make
/// them look like anything was never part of the build. elk shipped 170 bytes
/// for five components styled entirely in UnoCSS utilities.
///
/// Two limits, both deliberate. It reads class-name string literals out of the
/// compiled bundle, so UnoCSS attributify mode is invisible to it: elk's
/// components compile their utilities to props (`{ flex: "~ gap-2",
/// "items-center": "" }`) rather than a class attribute. It only fires when
/// coverage is near-total-loss, because partial coverage is normal: a design
/// system may apply a class the consuming app is expected to style, and a
/// state's own classes are not in this bundle at all.
pub(super) fn scan_class_coverage(js: &[u8], css: &[u8]) -> Option<BuildWarning> {
    // A stylesheet too small to be styling a component library at all. This
    // gate does more work than the percentage below it, as measuring the real
    // bundles showed: sakai-vue's fixed build scores 0% coverage. PrimeVue
    // applies `p-icon`, `p-hidden-accessible` and three more, and defines
    // every one of them from its runtime theme rather than from the emitted
    // CSS. That build is correct (1.1 MB of CSS, every Tailwind utility
    // present, components rendering properly), yet a bare percentage would
    // call it the worst bundle in the set. Only an accident of token count
    // (5, one below the floor) kept it quiet.
    //
    // So a low percentage is reportable only when the stylesheet is also
    // implausibly small. elk's broken build is 170 bytes for nine utility
    // classes; every healthy build in the set is 9 KB to 2.8 MB. Two cheap
    // independent facts, and a design system that injects its classes at
    // runtime trips neither.
    if css.len() > CLASS_COVERAGE_MAX_CSS_BYTES {
        return None;
    }
    let js = std::str::from_utf8(js).ok()?;
    let css = std::str::from_utf8(css).ok()?;
    let tokens = collect_applied_class_tokens(js);
    // Below this there is nothing to measure: a handful of tokens is as
    // easily a design system with no classes at all as a broken build.
    if tokens.len() < CLASS_COVERAGE_MIN_TOKENS {
        return None;
    }
    let mut missing: Vec<&str> = tokens
        .iter()
        .filter(|t| !css_defines_class(css, t))
        .map(|s| s.as_str())
        .collect();
    let covered = tokens.len() - missing.len();
    let pct = (covered * 100) / tokens.len();
    if pct > CLASS_COVERAGE_PCT_THRESHOLD {
        return None;
    }
    missing.sort_unstable();
    let sample: Vec<&str> = missing.iter().take(8).copied().collect();
    Some(BuildWarning::new(
        "css_class_coverage",
        format!(
            "The build emitted only {} bytes of CSS, and of the {} distinct class names the \
             components apply it defines {}. Most of what they reference resolves to no rule \
             at all. Missing: {}{}. Usually a utility framework that was never wired into the \
             build (`tailwind.build:` / `unocss.build:`, or — when the config lives in a \
             workspace package or the repo pins its own UnoCSS major — the repo's own plugin \
             call in `build.pluginsSource:`) or a global stylesheet the entry does not import \
             (the top-level `cssEngineImports:` key).",
            css.len(),
            tokens.len(),
            covered,
            sample.join(", "),
            if missing.len() > sample.len() {
                format!(", +{} more", missing.len() - sample.len())
            } else {
                String::new()
            },
        ),
    ))
}

/// See [`scan_class_coverage`]. Measured across nine real bundles (the six
/// repos from issue #256, before and after their manifests were fixed): the
/// literal-class harvest yields 3–14 tokens, because a design system built out
/// of an app's components computes most of its classes, scopes them, or, with
/// UnoCSS attributify, never writes a class attribute at all. A floor of 12
/// silenced elk's broken build, the one case in the set this check is for:
/// 8 real utility tokens against 170 bytes of CSS. Six is low enough to fire
/// there and high enough that sakai-vue (5) and shadcn-nuxt (3), whose
/// utilities live in state markup rather than in the bundle, stay quiet.
pub(super) const CLASS_COVERAGE_MIN_TOKENS: usize = 6;
/// See [`scan_class_coverage`]. Measured: 22% on elk's broken build, 88–100%
/// on every healthy build in the set. The gap is wide, so the exact value
/// matters little; the size gate above is what does the work.
pub(super) const CLASS_COVERAGE_PCT_THRESHOLD: usize = 50;

/// See [`scan_class_coverage`]. A stylesheet larger than this is doing real
/// work, whatever its coverage figure says. elk's broken build: 170 bytes.
/// The smallest healthy build in the set: 9,079 bytes.
pub(super) const CLASS_COVERAGE_MAX_CSS_BYTES: usize = 4096;

/// Test/measurement hook for [`collect_applied_class_tokens`], so the
/// `scan_bundle_warnings` example can show what the harvest actually saw on a
/// real bundle. The harvest is the half of the coverage check most likely to
/// be silently wrong: it read 115 phantom class names out of PrimeVue before
/// `literal_class_value_start` existed, so being able to print it matters.
pub fn debug_applied_class_tokens(js: &[u8]) -> std::collections::HashSet<String> {
    std::str::from_utf8(js)
        .map(collect_applied_class_tokens)
        .unwrap_or_default()
}

/// Companion to [`debug_applied_class_tokens`]: which of those tokens the
/// stylesheet defines, and which it does not, regardless of whether the
/// thresholds would report anything. This is what the coverage percentage is
/// computed from, and printing it is how the threshold was set.
pub fn debug_class_coverage(js: &[u8], css: &[u8]) -> (Vec<String>, Vec<String>) {
    let Ok(css) = std::str::from_utf8(css) else {
        return (Vec::new(), Vec::new());
    };
    let toks = debug_applied_class_tokens(js);
    let mut defined: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    for t in toks {
        if css_defines_class(css, &t) {
            defined.push(t);
        } else {
            missing.push(t);
        }
    }
    defined.sort();
    missing.sort();
    (defined, missing)
}

/// Class names a compiled bundle applies, harvested from `class:` / `class=` /
/// `className:` string literals. Covers the shapes Vue's and React's compiled
/// output actually emit (`class: "a b c"`, `class: ["a b", x]`,
/// `class: u(["a b"])`) by taking the first string literal after the key.
pub(super) fn collect_applied_class_tokens(js: &str) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    for key in ["class", "className"] {
        let mut i = 0;
        while let Some(rel) = js[i..].find(key) {
            let at = i + rel;
            i = at + key.len();
            // Must be a whole word: `class` in `classList` is not a class
            // attribute, and neither is the tail of `myclass`.
            let before_ok = at == 0
                || !matches!(js.as_bytes()[at - 1],
                    b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$');
            if !before_ok {
                continue;
            }
            let rest = &js[i..];
            // Only `:` or `=` follows the key of a class binding.
            let after = rest.trim_start();
            if !(after.starts_with(':') || after.starts_with('=')) {
                continue;
            }
            // Two different spans, and conflating them silently dropped every
            // long class list. Deciding whether this value is a literal at all
            // needs only the few characters between the key and the quote. The
            // content can be much longer: elk's `class: ["common-checkbox flex
            // items-center cursor-pointer py-1 text-md w-full gap-y-1"` is 78
            // characters, so a 64-char window found the opening quote, failed
            // to find the closing one, and skipped the whole binding. That
            // harvested 0 tokens from a bundle whose components are nothing
            // but utility classes.
            let decide = &rest[..floor_char_boundary(rest, CLASS_LITERAL_WINDOW)];
            let Some(q) = literal_class_value_start(decide) else {
                continue;
            };
            let content = &rest[q + 1..floor_char_boundary(rest, q + 1 + CLASS_LITERAL_MAX_LEN)];
            let Some(end_rel) = content.find('"') else {
                continue;
            };
            for tok in content[..end_rel].split_ascii_whitespace() {
                if is_plausible_class_token(tok) {
                    out.insert(tok.to_string());
                }
            }
        }
    }
    out
}

/// Offset of the opening quote when a `class` key's value is a string literal,
/// or `None` when the value is computed.
///
/// The distinction carries the whole check. PrimeVue's compiled components read
/// `class: t.cx("root")`, where the string is an argument to a runtime lookup
/// and `root` is a style key rather than a class name. Grabbing the first
/// literal in a window read 115 "class names" out of sakai-vue (`body`,
/// `caption`, `checked`, and `class` itself) and reported them missing from
/// both its broken and its fixed build.
///
/// So between the key and the quote, allow only whitespace and array or call
/// scaffolding, and allow `(` only when an `[` follows it. That keeps Vue's
/// `class: u(["a b c"`, a real class list behind `normalizeClass`, and rejects
/// `cx("root")`, a regex literal, and an object.
pub(super) fn literal_class_value_start(window: &str) -> Option<usize> {
    let b = window.as_bytes();
    // Step over the `:` / `=` itself.
    let mut i = 0;
    while i < b.len() && (b[i] as char).is_ascii_whitespace() {
        i += 1;
    }
    if i < b.len() && (b[i] == b':' || b[i] == b'=') {
        i += 1;
    }
    while i < b.len() {
        match b[i] {
            c if (c as char).is_ascii_whitespace() => i += 1,
            b'[' => i += 1,
            b'"' => return Some(i),
            // A call is allowed only when it opens an array. Vue wraps a real
            // class list in `normalizeClass`, minified to `u([…])`, so the
            // identifier has to be stepped over, but `cx("root")`, whose call
            // opens a string, must not be, and neither must `j(t.cx("icon"))`,
            // whose call opens another call.
            c if c.is_ascii_alphabetic() || c == b'_' || c == b'$' => {
                let mut j = i;
                while j < b.len()
                    && (b[j].is_ascii_alphanumeric()
                        || matches!(b[j], b'_' | b'$' | b'.'))
                {
                    j += 1;
                }
                if j >= b.len() || b[j] != b'(' {
                    return None;
                }
                j += 1;
                while j < b.len() && (b[j] as char).is_ascii_whitespace() {
                    j += 1;
                }
                if j < b.len() && b[j] == b'[' {
                    i = j + 1;
                } else {
                    return None;
                }
            }
            _ => return None,
        }
    }
    None
}

/// How far past a `class:` key to look while deciding whether its value is a
/// string literal at all. Only scaffolding lives in here: `: ["`, `: u(["`.
pub(super) const CLASS_LITERAL_WINDOW: usize = 64;

/// Longest class-attribute string we will read once we know it is a literal.
/// A real class list runs long: elk's checkboxes carry 78 characters of
/// utilities, and a Tailwind component with responsive variants goes further.
pub(super) const CLASS_LITERAL_MAX_LEN: usize = 1024;

/// Largest index `<= i` that is a `char` boundary in `s`, so slicing a
/// minified bundle at a fixed offset cannot panic mid-character. Bundles carry
/// plenty of non-ASCII: elk ships emoji shortcodes and CJK strings.
pub(super) fn floor_char_boundary(s: &str, i: usize) -> usize {
    let mut i = i.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Filters the harvest down to things that could be a class name in a
/// stylesheet. Rejects the interpolation fragments and CSS-in-JS hashes that
/// share the same string position but could never match a selector.
pub(super) fn is_plausible_class_token(tok: &str) -> bool {
    if tok.len() < 2 || tok.len() > 64 {
        return false;
    }
    let first = tok.as_bytes()[0];
    if !first.is_ascii_alphabetic() && first != b'_' {
        return false;
    }
    tok.bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b':' | b'/' | b'.' | b'[' | b']' | b'%' | b'!' | b'(' | b')' | b'#' | b','))
}

/// Whether the stylesheet carries a selector for this class. Requires the
/// class name to be followed by something that cannot continue an identifier,
/// so `.flex` does not match `.flex-col`.
pub(super) fn css_defines_class(css: &str, token: &str) -> bool {
    // A CSS selector escapes `:` `/` `.` `[` `]` `%` `!` `(` `)` `#` `,` with a
    // backslash, which is how `md:flex` and `w-1/2` appear in the file.
    let mut needle = String::with_capacity(token.len() * 2 + 1);
    needle.push('.');
    for c in token.chars() {
        if !c.is_ascii_alphanumeric() && c != '-' && c != '_' {
            needle.push('\\');
        }
        needle.push(c);
    }
    let bytes = css.as_bytes();
    let mut i = 0;
    while let Some(rel) = css[i..].find(&needle) {
        let at = i + rel;
        let end = at + needle.len();
        let ok = end >= bytes.len()
            || !matches!(bytes[end], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'\\');
        if ok {
            return true;
        }
        i = at + 1;
    }
    false
}

/// Scan built CSS for unprocessed Tailwind input directives. Returns the
/// list of directive keywords found verbatim in the output (including the
/// v4 `@import "tailwindcss"` entry, whitespace-insensitive). Empty when
/// the CSS is clean or non-UTF-8.
pub(super) fn scan_unprocessed_tailwind_directives(css: &[u8]) -> Vec<&'static str> {
    let Ok(text) = std::str::from_utf8(css) else {
        return Vec::new();
    };
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let mut found: Vec<&'static str> = Vec::new();
    for d in TAILWIND_INPUT_DIRECTIVES {
        if text.contains(d) {
            found.push(d);
        }
    }
    if compact.contains("@import\"tailwindcss\"") || compact.contains("@import'tailwindcss'") {
        found.push("@import \"tailwindcss\"");
    }
    found
}
