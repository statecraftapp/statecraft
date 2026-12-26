use super::*;

/// Run non-fatal styling diagnostics on a finished bundle's JS and CSS bytes.
///
/// Warn-only (never fails a publish) and purely byte-level with no hardcoded
/// class/token tables. Public so `cargo run -p statecraft-sync-core --example
/// scan_bundle_warnings -- <bundle.js> [bundle.css]` can test bundles on disk.
pub fn scan_css_warnings(
    js: &[u8],
    css: Option<&[u8]>,
    runtime_css_in_js: bool,
) -> Vec<BuildWarning> {
    let mut warnings: Vec<BuildWarning> = Vec::new();
    match css {
        None => {
            // Emit `css_empty` during build so CLI and CI see it before publish.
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

/// Warn when the emitted CSS references a font family that nothing declares.
///
/// Computes `used - declared(@font-face) - FRAME_SUPPLIED_FAMILIES - manifest fonts:`.
/// Scans both `font-family:` and `font:` shorthand declarations (libraries like
/// Vuetify declare icon faces via `font: normal normal normal 24px/1 "Material Design Icons"`).
/// Applies to all faces uniformly with no hardcoded icon-font allowlist.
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
    // Only warn if the repo actually ships a webfont; repos using system/fallback
    // fonts are not missing anything.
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

/// Whether the repo loads any webfont (font file extensions, `@font-face`, or
/// `next/font`). Suppresses `font_family_not_bundled` for repos that only use
/// named system-font stacks and ship no webfonts at all.
///
/// Intentionally a repo-wide boolean rather than a per-family match: matching
/// specific family names across `@font-face`, filenames, and `localFont` has
/// high false-negative risk. Only runs when a family is already missing.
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
    // Used by `scan_missing_font_faces` to verify the repo ships a webfont.
    repo_root: &Path,
    // Bundle entry, used by `scan_dropped_css_imports` to inspect `sideEffects`.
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

/// Warn when a side-effect CSS import inside an entry package was dropped by
/// Rollup due to `package.json`'s `sideEffects` field (`false` or a list
/// omitting the importing module's extension).
///
/// Checks CSS declarations (rather than selectors, which minifiers rewrite)
/// against the emitted CSS. Reports rather than patching Vite config: setting
/// `moduleSideEffects: true` in `resolveId` is a no-op (Rollup evaluates
/// `sideEffects` on the importing package before resolving the CSS id), and
/// overriding `treeshake.moduleSideEffects` disables tree-shaking globally.
/// Authors fix it by importing the stylesheet directly in `build.entrySource:`.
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
            // An included stylesheet contributes every one of its declarations;
            // checking "not all present" catches dropped sheets even when other
            // rules happen to share some declarations.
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

/// Package directories the bundle's entry reaches into (from `build.entry` or
/// `from '...'` specifiers in `build.entrySource`). Restricting the scan to
/// these packages avoids false positives on unrelated stylesheets elsewhere in
/// a monorepo.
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

/// Warn when a bundle exports PascalCase names (likely components) but the
/// manifest exposes none of them (`scope:` is empty and `scopeNamespace:` is
/// unset), which leaves every exported component unbound at eval time.
///
/// Only PascalCase exports count so utility-only bundles (`useToast`, `cn`)
/// with an intentional empty `scope:` stay quiet; a non-empty `scope:` is
/// treated as deliberate curation with no coverage threshold.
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

/// Whether a `scope:` name looks like a library icon-set component rather than
/// an app component that contains an icon (e.g. `IconButton`, `PriorityIcon`).
/// Matches bare `Icon` or a 1–3 letter library prefix + `Icon` (`VIcon`,
/// `VaIcon`, `ElIcon`, `NIcon`, `QIcon`).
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

/// Minimum SVG path literals indicating an inline-SVG icon set in the bundle.
/// Small self-contained icon components with only a few paths are handled by
/// [`icon_component_draws_its_own_glyphs`]; this count catches larger icon
/// sets whose glyph modules sit too far from the icon component binding.
pub(super) const SVG_ICON_PATH_MIN: usize = 40;

/// Maximum byte distance between an icon component's binding and an SVG path
/// literal to consider the component self-contained (draws its own glyphs).
pub(super) const ICON_GLYPH_PROXIMITY_BYTES: usize = 1024;

/// Warn when `scope:` exposes an icon component but the bundle has no visible
/// glyph source.
///
/// Triggered from manifest `scope:` names (rather than CSS `font-family`
/// scans, which miss host-loaded icon fonts). Silenced if any glyph source is
/// present:
/// - an `@font-face` in emitted CSS;
/// - manifest `fonts:` or `stylesheets:`;
/// - UnoCSS `presetIcons` output (`--un-icon`);
/// - inline SVG paths ([`SVG_ICON_PATH_MIN`] or [`ICON_GLYPH_PROXIMITY_BYTES`]).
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

/// Detect SVG glyphs shipped via `data:image/svg+xml` or `.svg` URLs on
/// glyph-carrying properties (`mask-image`, `-webkit-mask-image`,
/// `background-image`). Anchored to those properties rather than scanning the
/// whole stylesheet so decorative `background` shorthands don't silence the check.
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

/// True when an icon component ships its own inline SVG paths near its binding.
///
/// Maps each `scope:` name to its local minified binding via the ESM export map
/// (`export { Fe as Icon }`), then checks whether any whole-word occurrence of
/// that binding sits within [`ICON_GLYPH_PROXIMITY_BYTES`] of an SVG path
/// literal. Uses all occurrences rather than declarations alone because mangled
/// names have no reliable declaration syntax without full parsing.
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

/// Detect default imports of externals whose runtime pin exports named bindings
/// only (e.g. `import Vue from 'vue'`), which fail at load time.
///
/// Anchors on the quoted specifier and walks backwards over valid import-clause
/// bytes (`from` -> clause -> `import`), so `import "vue"`, `import("vue")`,
/// and `export * from "vue"` are naturally excluded. Bounded to the leading
/// `IMPORT_HEADER_SCAN_BYTES` (also avoids matching usage snippets in strings).
/// Known false negative: inline block comments in the clause (`import a /*c*/ from "vue"`),
/// which Rollup never emits.
pub(super) fn external_default_imports(js: &[u8]) -> Vec<&'static str> {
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
    // `EXTERNALS_WITHOUT_DEFAULT_EXPORT` describes the host's pinned URL, not
    // the npm package — skip specifiers re-pinned via `peers:` to match the
    // bundle-load check.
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

/// Escape regex metacharacters for embedding in a JS `new RegExp("...")` string.
/// `/` is omitted because it only needs escaping inside `/.../` literals.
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

/// Warn when the repo has a non-empty `public/` directory, which Vite skips
/// (`build.copyPublicDir: false`) so large static trees aren't uploaded as
/// bundle assets. Uses `fs::metadata` only, capped at `WALK_CAP` entries.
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

/// Warn when a high fraction of `var(--x)` references in emitted CSS have no
/// matching declaration and no fallback.
///
/// Uses a ratio rather than a raw count because runtime theme providers and
/// layout primitives legitimately inject custom properties at runtime (e.g.
/// `--p-*`, `--radix-*`). References with fallbacks (`var(--x, 1rem)`) are
/// excluded from the numerator since they are intentional optional hooks.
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

/// Warn when a near-empty stylesheet leaves almost all component class names
/// undefined.
///
/// Only scans class-name string literals in JS (so UnoCSS attributify props
/// are invisible) and only fires on near-total loss, since partial coverage is
/// normal for app-styled or state-level classes.
pub(super) fn scan_class_coverage(js: &[u8], css: &[u8]) -> Option<BuildWarning> {
    // Gate on stylesheet size as well as percentage: libraries that inject
    // component classes from a runtime theme (e.g. PrimeVue) can score 0%
    // class coverage while shipping a full utility stylesheet.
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

/// Minimum harvested class tokens before [`scan_class_coverage`] fires (low
/// enough to catch small utility-based bundles without false-firing on bundles
/// whose utilities live only in state markup).
pub(super) const CLASS_COVERAGE_MIN_TOKENS: usize = 6;
/// Coverage percentage ceiling for [`scan_class_coverage`].
pub(super) const CLASS_COVERAGE_PCT_THRESHOLD: usize = 50;

/// Stylesheet size ceiling for [`scan_class_coverage`]; larger stylesheets are
/// presumed to carry real styling regardless of literal-class coverage.
pub(super) const CLASS_COVERAGE_MAX_CSS_BYTES: usize = 4096;

/// Test/measurement hook for [`collect_applied_class_tokens`], used by the
/// `scan_bundle_warnings` example.
pub fn debug_applied_class_tokens(js: &[u8]) -> std::collections::HashSet<String> {
    std::str::from_utf8(js)
        .map(collect_applied_class_tokens)
        .unwrap_or_default()
}

/// Companion to [`debug_applied_class_tokens`]: splits tokens into defined vs
/// missing in `css`.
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
            // Use a short window to decide if the value is a literal, then a
            // longer window for the class list itself so long utility strings
            // aren't truncated before their closing quote.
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
/// or `None` when computed (e.g. `class: t.cx("root")`). Allows only whitespace
/// and array/call scaffolding between key and quote, and `(` only when followed
/// by `[` (keeping Vue's `u(["a b"])` while rejecting helper calls/regexes/objects).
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
