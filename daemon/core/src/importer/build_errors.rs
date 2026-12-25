//! Translate raw Rollup/Vite/PostCSS error text into structured
//! [`ImportError`] records the UI can render as a card. Each pattern
//! produces a title ("esm.sh can't find export X") + a detail (the raw
//! line) + a suggestion (concrete YAML/npm recipe).
//!
//! Kept as a flat lookup table: new patterns are one-line additions. The
//! UI always has the raw log file alongside the structured error, so a
//! missed pattern still leaves the user something to copy/paste.

use std::collections::BTreeSet;
use std::path::Path;

use super::workspace::{WorkspaceMember, WorkspaceRoot};
use super::ImportError;

/// Every named import the build had to shim because the module it came
/// from doesn't export it, read off the `SC_MISSING_EXPORT` markers the
/// generated `vite.config.mjs` writes.
///
/// Rollup aborts on the first such name, so a shim short by five exports
/// costs five full builds to discover, one name at a time, which no agent
/// converges on at any attempt budget. The config sets `shimMissingExports`
/// so every name is reported, and a guard plugin fails the build so a
/// shimmed bundle can't be published; this reads what that produced and says
/// it in one message.
///
/// The match is on markers rather than on prose: rollup has two wordings for
/// this condition (`"X" is not exported by "y"` and `Exported variable "X" is
/// not defined in "y"`), so matching text would silently miss half the cases.
/// No markers ⇒ `None` ⇒ the caller falls through to [`classify`].
///
/// `aliases` + `scratch` let an exporter that is one of our own synthesised
/// alias modules be named as the alias the author actually wrote (`#imports`)
/// rather than as `statecraft.alias.imports.0.ts`, which would mean nothing
/// to them.
pub fn missing_exports(
    log: &str,
    aliases: &[super::bundler::BundleAlias],
    scratch: &Path,
) -> Option<ImportError> {
    let clean = strip_ansi(log);
    // Exporter -> names, insertion-ordered so the message reads in the order
    // the build hit them. `raw` is kept beside the display label so a
    // namespace conflict (which reports rollup module ids) can be matched
    // against it.
    let mut groups: Vec<Group> = Vec::new();
    let mut truncated = false;
    for line in clean.lines() {
        let line = line.trim();
        if line == "SC_MISSING_EXPORT_TRUNCATED" {
            truncated = true;
            continue;
        }
        let Some(rest) = line.strip_prefix("SC_MISSING_EXPORT\t") else {
            continue;
        };
        let mut parts = rest.splitn(2, '\t');
        let (Some(exporter), Some(binding)) = (parts.next(), parts.next()) else {
            continue;
        };
        let exporter = exporter.trim();
        let (label, kind) = exporter_label(exporter, aliases, scratch);
        match groups.iter_mut().find(|g| g.label == label) {
            Some(group) => {
                let b = binding.trim().to_string();
                if !group.names.contains(&b) {
                    group.names.push(b);
                }
            }
            None => groups.push(Group {
                label,
                kind,
                raw: exporter.to_string(),
                names: vec![binding.trim().to_string()],
            }),
        }
    }
    if groups.is_empty() {
        return None;
    }

    let total: usize = groups.iter().map(|g| g.names.len()).sum();
    let mut detail = String::new();
    for group in &groups {
        detail.push_str(&format!("{}\n    {}\n", group.label, group.names.join(", ")));
    }
    if truncated {
        detail.push_str("\n(more were reported than we list here)\n");
    }

    Some(ImportError {
        command: None,
        title: format!(
            "{total} name{} imported but not exported",
            if total == 1 { "" } else { "s" }
        ),
        detail,
        suggestion: Some(suggestion_for(&groups, &namespace_conflicts(&clean))),
        log_path: None,
    })
}

/// One exporter the build reported missing names from, with everything the
/// suggestion needs to say why it is short of them.
struct Group {
    /// How the exporter is named to the author.
    label: String,
    kind: ExporterKind,
    /// The rollup module id as reported, for matching against a conflict.
    raw: String,
    names: Vec<String>,
}

/// What kind of module an exporter is. The suggestion is written against this
/// key. It used to print the `aliases[].source` advice unconditionally, which
/// is right for exactly one of these and sent the author of issue #260 looking
/// at `#imports` twice.
#[derive(PartialEq, Eq, Clone, Copy)]
enum ExporterKind {
    /// One of our synthesised `aliases[].source` shims.
    AliasShim,
    /// One of the three modules we synthesise from an inline manifest key.
    /// Carries the key, so the advice can name what the author wrote.
    Synthesised(&'static str),
    /// A module in the repo, or a package.
    Other,
}

/// Build the suggestion from the causes actually present, most-specific
/// first. Every block here is written for one cause and printed only when
/// that cause is in the log.
fn suggestion_for(groups: &[Group], conflicts: &[NamespaceConflict]) -> String {
    let mut out = String::from(
        "Each name above is imported by the build but missing from the module listed \
         above it. **This is the complete set for this build** — fix them all at once \
         rather than one per attempt.",
    );

    // 1. An ambiguous star re-export. When rollup warned about the same
    //    binding from the same module, the missing export is a symptom: the
    //    name was dropped, and the conflict names both modules it could have
    //    come from, which is the only actionable fact in the log.
    let hits: Vec<&NamespaceConflict> = conflicts
        .iter()
        .filter(|c| {
            groups
                .iter()
                .any(|g| same_module(&g.raw, &c.reexporter) && g.names.contains(&c.binding))
        })
        .collect();
    if !hits.is_empty() {
        out.push_str(
            "\n\nAt least one of these was dropped as an AMBIGUOUS STAR RE-EXPORT, not \
             left out. Per the ESM spec a name that two `export *` lines both carry is \
             excluded rather than merged, so it vanishes from the bundle and the import \
             above is the second thing to fail, not the first:",
        );
        for c in &hits {
            out.push_str(&format!(
                "\n\x20 - `{}` is exported by BOTH {}",
                c.binding,
                c.sources.join(" AND "),
            ));
        }
        out.push_str(
            "\n\nRe-export each of those names EXPLICITLY (`export { X } from '<the one \
             you want>';`) instead of leaving it to `export *`. The star lines can stay; \
             a named re-export shadows them.",
        );
    }

    // 2. A missing `default`. The bundle barrel reads exactly three modules
    //    through their default export, so this binding is decisive on its
    //    own, including for the `frame:` / `frameInstall:` path forms, whose
    //    exporter is a repo file we cannot recognise by name.
    let default_keys: Vec<&'static str> = groups
        .iter()
        .filter(|g| g.names.iter().any(|n| n == "default"))
        .map(|g| match g.kind {
            ExporterKind::Synthesised(key) => key,
            _ => "frame / frameInstall / plugins",
        })
        .collect();
    if !default_keys.is_empty() {
        out.push_str(&format!(
            "\n\n`default` is missing, which means the module named above it does not \
             DEFAULT-export. The bundle barrel reads it as `export {{ default as … }} \
             from '…'`, so a named export of the same name is not read at all. Fix the \
             module `{}` points at:\n\
             \x20 - `frameInstall` / `frameInstallSource` → `export default (app) => {{ app.use(…) }}`\n\
             \x20 - `frame` / `frameSource` → `export default ({{ children }}) => …` (a Vue SFC already does this)\n\
             \x20 - `plugins` / `pluginsSource` → `export default [ …vite plugins… ]`",
            default_keys[0],
        ));
    }

    // 3. An alias shim. The original text, printed only when one is actually
    //    among the exporters.
    if groups.iter().any(|g| g.kind == ExporterKind::AliasShim) {
        out.push_str(
            "\n\nFor the `aliases[].source` shim above, add the missing names to it. A shim \
             that stands in for a framework's virtual module (`#imports` and friends) usually \
             needs to re-export BOTH halves: the vendor's own stub for the framework runtime, \
             AND the underlying framework — e.g. `export * from '<lib>/…/stubs/<mode>.js'; \
             export * from 'vue';`. Aliasing a specifier REPLACES whatever resolved it before, \
             so you own its whole export surface from then on.",
        );
    }

    // 4. Anything else: a repo module or a package that is simply short of the
    //    name. There is nothing more to say here, and printing one of the
    //    blocks above instead is what issue #260 was about.
    if groups.iter().any(|g| g.kind == ExporterKind::Other)
        && !groups
            .iter()
            .any(|g| g.kind == ExporterKind::Other && g.names.iter().any(|n| n == "default"))
    {
        out.push_str(
            "\n\nWhere the module above is one of your own or a package, the name is genuinely \
             not exported from it — export it there, or import it from wherever it does live.",
        );
    }

    out
}

/// Two rollup module ids naming the same file. Exact first; a filename
/// comparison as the fallback, since `SHIMMED_EXPORT.exporter` and
/// `NAMESPACE_CONFLICT.reexporter` are produced by different code paths.
fn same_module(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let name = |p: &str| {
        Path::new(p)
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_default()
    };
    let (a, b) = (name(a), name(b));
    !a.is_empty() && a == b
}

/// A rollup ambiguous-re-export warning, read off the `SC_NAMESPACE_CONFLICT`
/// markers the generated `vite.config.mjs` writes.
///
/// Rollup emits this as a warning (`NAMESPACE_CONFLICT`, or
/// `AMBIGUOUS_EXTERNAL_NAMESPACES` when the sources are external) and carries
/// on. The name is gone from the bundle either way (issue #261), so the build
/// then either fails a line later with a missing export that names the wrong
/// module, or goes green short one component.
pub struct NamespaceConflict {
    /// The module whose `export *` lines collided.
    pub reexporter: String,
    /// The name that was dropped.
    pub binding: String,
    /// The modules it could have come from. Two or more, or rollup would not
    /// have warned.
    pub sources: Vec<String>,
}

/// Parse every `SC_NAMESPACE_CONFLICT` marker out of a build log.
pub fn namespace_conflicts(log: &str) -> Vec<NamespaceConflict> {
    let mut out: Vec<NamespaceConflict> = Vec::new();
    for line in log.lines() {
        let Some(rest) = line.trim().strip_prefix("SC_NAMESPACE_CONFLICT\t") else {
            continue;
        };
        let mut parts = rest.splitn(3, '\t');
        let (Some(reexporter), Some(binding)) = (parts.next(), parts.next()) else {
            continue;
        };
        let sources: Vec<String> = parts
            .next()
            .unwrap_or_default()
            .split(" | ")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        let (reexporter, binding) = (reexporter.trim().to_string(), binding.trim().to_string());
        if out
            .iter()
            .any(|c| c.reexporter == reexporter && c.binding == binding)
        {
            continue;
        }
        out.push(NamespaceConflict {
            reexporter,
            binding,
            sources,
        });
    }
    out
}

/// A [`BuildWarning`] for conflicts on a build that succeeded, where nothing
/// else will ever mention them. This is the half of issue #261 that does real
/// damage: `export * from '<ui-lib>'` beside `export * from
/// './local-components'` drops the wrapper the author wrote, the build is
/// green, and the component is simply not in the palette.
pub fn namespace_conflict_warning(log: &str) -> Option<super::BuildWarning> {
    let conflicts = namespace_conflicts(&strip_ansi(log));
    if conflicts.is_empty() {
        return None;
    }
    let listed: Vec<String> = conflicts
        .iter()
        .take(10)
        .map(|c| format!("`{}` (from {})", c.binding, c.sources.join(" or ")))
        .collect();
    let more = conflicts.len().saturating_sub(listed.len());
    Some(super::BuildWarning::new(
        "ambiguous_star_reexport",
        format!(
            "{} name{} exported by two `export *` sources at once, so the bundle did not get \
             the one you meant — an ambiguous star re-export is excluded per the ESM spec, and \
             where the sources are external packages rollup cannot read, it GUESSES one. \
             {}{} Re-export each of them explicitly (`export {{ X }} from '<the one you want>';`) \
             in your `entrySource` / entry barrel; the star lines can stay, a named re-export \
             shadows them.",
            conflicts.len(),
            if conflicts.len() == 1 { " is" } else { "s are" },
            listed.join(", "),
            if more > 0 {
                format!(", and {more} more.")
            } else {
                ".".to_string()
            },
        ),
    ))
}

/// Name an exporter path the way its author would recognise it, and say what
/// kind of module it is so the suggestion can be written for that kind.
///
/// Two renames happen here, both for the same reason: a scratch filename means
/// nothing to the author. An alias whose target we synthesised is reported as
/// the alias name; one of the three modules we synthesise from an inline
/// manifest key is reported as that key.
fn exporter_label(
    exporter: &str,
    aliases: &[super::bundler::BundleAlias],
    scratch: &Path,
) -> (String, ExporterKind) {
    let path = Path::new(exporter);
    let file = path
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_default();
    for alias in aliases {
        if let Some(name) = alias.scratch_filename_if_inline() {
            if name == file {
                return (
                    format!("`{}` (your aliases[].source shim)", alias.name),
                    ExporterKind::AliasShim,
                );
            }
        }
    }
    // Only when the file really is in the scratch dir: a repo may legitimately
    // own a file called `import-entry.ts`, and reporting that one as the
    // author's `entrySource` would be wrong.
    if path.parent() == Some(scratch) {
        let key = match file.as_str() {
            "import-frame-install.ts" => Some("build.frameInstallSource"),
            "import-entry.ts" => Some("build.entrySource"),
            "statecraft.plugins.mjs" => Some("build.pluginsSource"),
            other if other.starts_with("import-frame.") => Some("build.frameSource"),
            _ => None,
        };
        if let Some(key) = key {
            return (
                format!("`{key}` (synthesised as {file})"),
                ExporterKind::Synthesised(key),
            );
        }
    }
    (exporter.to_string(), ExporterKind::Other)
}

/// Strip ANSI colour/cursor escapes so marker matching isn't defeated by
/// the terminal codes pnpm/vite emit.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            while let Some(&n) = chars.peek() {
                chars.next();
                if n.is_ascii_alphabetic() {
                    break;
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Try to identify a known-bad Vite build output. Returns `None` if the
/// log doesn't match any pattern, in which case the caller should fall
/// back to a generic "build failed" message with the log attached.
///
/// `workspace`, when supplied, lets unresolved-import diagnoses
/// recognise workspace-sibling subpaths (e.g. `@plane/propel/tooltip`
/// where `@plane/propel` is a sibling whose `dist/` isn't built) and
/// surface a `--workspace-build-cmd` remediation instead of the
/// misleading `npm install @plane/propel/tooltip` (which 404s for
/// workspace subpaths).
///
/// Patterns are ordered most-specific-first: distinctive infrastructure
/// errors (OOM, native binding, subpath, SCSS) take precedence over the
/// generic "unresolved import" + PostCSS catches. The first match wins.
pub fn classify(
    log: &str,
    workspace: Option<&WorkspaceRoot>,
    // `build.extraPackages` names. A specifier in this set has already been
    // through the scratch fallback resolver, so it gets a different
    // remediation; see `unresolved_import_error`.
    extra_packages: &BTreeSet<String>,
) -> Option<ImportError> {
    // Missing `lucide-react`. Placed before the generic unresolved-import
    // handler so its targeted hint wins. It used to fire against the
    // daemon's auto-injected `export * as Lucide …`, removed in 2026-05 as
    // a "detect, don't ask" violation; it still fires when the user's own
    // components import lucide-react and the package isn't installed.
    if log.contains("lucide-react")
        && (log.contains("Could not resolve") || log.contains("failed to resolve import"))
    {
        return Some(ImportError {
            command: None,
            title: "`lucide-react` not installed".to_string(),
            detail: "A component imports `lucide-react` but the package isn't in your dependencies.".to_string(),
            suggestion: Some("Run `npm install lucide-react` in your project and re-import.".to_string()),
            log_path: None,
        });
    }

    // esbuild rejecting a `define` value. The message names the offending
    // value but not the rule, and the value can arrive from two places: the
    // manifest's `defines:` block (validated at parse time since 2026-09-02),
    // or a `define` injected by user plugin code in `build.pluginsSource`,
    // which is arbitrary and cannot be checked ahead of time. Both produce
    // this identical, unhelpful line, and a real import burned four build
    // attempts on it.
    if let Some(value) = extract_between(log, "Invalid define value (must be an entity name or JS literal): ", "\n") {
        let value = value.trim();
        return Some(ImportError {
            command: None,
            title: format!("Invalid `define` value: `{value}`"),
            detail: format!(
                "A build-time `define` was given the value `{value}`, which esbuild refuses. \
                 A define value is substituted into the source VERBATIM, so it has to be a JS \
                 literal or an entity name — and a STRING therefore needs its own quotes INSIDE \
                 it. `{value}` is being read as code, where it is a syntax error."
            ),
            suggestion: Some(format!(
                "Quote it: `\"{value}\"` (a JSON string), not `{value}`.\n\n\
                 Check BOTH places a define can come from:\n\
                 \x20 1. The manifest's `defines:` block — value: '\"{value}\"'\n\
                 \x20 2. A `define` injected by your `pluginsSource` code, e.g. \
                 `define: {{ __APP_VERSION__: '{value}' }}` — this needs \
                 `JSON.stringify(...)` around it, or the quotes written by hand.\n\n\
                 Numbers, booleans, `null` and object literals are fine unquoted; only strings \
                 need the extra layer."
            )),
            log_path: None,
        });
    }

    // Node out-of-memory. Catches both the Vite/Vitest fail-shape and the raw
    // V8 fatal. Common in monorepos with hundreds-of-components barrels. The
    // daemon ships its own scratch toolchain, so the fix is an env var on the
    // daemon rather than on the user's app.
    if log.contains("JavaScript heap out of memory") {
        return Some(ImportError {
            command: None,
            title: "Node ran out of memory during bundling".to_string(),
            detail:
                "V8's default heap limit (~4 GiB on macOS arm64) wasn't enough to bundle this design system. \
                 Usually means the barrel is too broad or pulls in a heavy transitive graph."
                    .to_string(),
            suggestion: Some(
                "Two fixes: (1) trim the barrel — split into a narrower scope of components — or (2) launch the daemon with more heap, e.g. `NODE_OPTIONS=--max-old-space-size=8192 statecraft sync <folder>` (or set the env var in the tray's launch agent / shell profile)."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // React Native + Web codebases. The bundler hits raw Flow syntax
    // (`import typeof * as X from './X.js.flow'`) inside
    // `node_modules/react-native/index.js` because the user's app aliases
    // `react-native -> react-native-web` in its own `vite.config.ts`,
    // which the daemon doesn't read. Without the alias Vite tries to
    // parse RN's source as JavaScript and chokes on Flow type imports.
    // Round-2 bluesky.
    if log.contains("react-native/index.js")
        && (log.contains("Expected 'from', got 'typeOf'")
            || log.contains("Expected 'from', got 'typeof'"))
    {
        return Some(ImportError {
            command: None,
            title: "React-Native-Web alias missing".to_string(),
            detail:
                "The bundler tried to parse `node_modules/react-native/index.js` as JavaScript and \
                 hit Flow syntax (`import typeof ...`). React-Native-Web codebases alias \
                 `react-native` to `react-native-web` in the app's `vite.config.ts`, but the daemon \
                 doesn't read that file."
                    .to_string(),
            suggestion: Some(
                "Add 2 entries to `aliases:` in `statecraft.yaml`: `react-native` pointing at \
                 the `react-native-web` folder in `node_modules`, and `react-native/Libraries` \
                 pointing at its `dist/cjs/Libraries` folder. Then run \
                 `statecraft design-system rebuild <workspace>/<slug>`. \
                 The first alias covers the bare specifier; the second handles the deeper imports \
                 some RN-Web codebases reach for. Make sure `react-native-web` is installed in \
                 your repo's deps (it usually is in any web build of an Expo / RN app)."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // Native binding mismatch. Typically fires when the daemon's
    // persistent scratch `node_modules` was installed against a different
    // Node version (e.g. user upgraded Node) or a different architecture
    // (M1 vs Rosetta vs amd64). The fix is always "blow away the scratch
    // node_modules so the daemon reinstalls". We don't auto-clear, per
    // "ask, don't detect"; the message names the path to remove instead.
    if log.contains("Module did not self-register")
        || log.contains("was compiled against a different Node.js version")
        || log.contains("NODE_MODULE_VERSION")
        || (log.contains("dlopen") && log.contains("Symbol not found"))
    {
        return Some(ImportError {
            command: None,
            title: "Native binding mismatch in scratch toolchain".to_string(),
            detail:
                "A native module in the daemon's per-slug scratch `node_modules` was compiled \
                 for a different Node version or CPU architecture than the one running the daemon \
                 right now. Stale scratch dirs survive Node upgrades and cause this."
                    .to_string(),
            suggestion: Some(
                "Delete the scratch's `node_modules` and save any file in the repo to retrigger — \
                 the daemon reinstalls from scratch against the current Node binary. The scratch is \
                 `.statecraft-live-build/<slug>/`, next to the `statecraft.yaml` that builds this \
                 slug — or inside `install.installCwd` when the manifest sets one, since the scratch \
                 nests there so inline frame/plugin source can resolve the app's own dependencies."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // Package subpath not in the package's `exports` map. Modern packages
    // (React 19, MUI 6, react-aria, etc.) lock down which subpaths
    // consumers can import; deep-importing into `dist/` or `internal/`
    // fails here. Rollup's wording is recognisable.
    if let Some(subpath) = extract_between(log, "Package subpath '", "'") {
        // The package name appears in a subsequent path-fragment. We
        // don't extract it, since the build excerpt shows it, so the
        // suggestion stays generic.
        return Some(ImportError {
            command: None,
            title: format!("Subpath `{subpath}` isn't exposed by its package"),
            detail: format!(
                "The bundler tried to import `{subpath}`, but the package's `exports` map in its \
                 package.json doesn't list this path as a public entry point. Modern libraries lock \
                 their internals down this way."
            ),
            suggestion: Some(
                "Either import from a path the package actually exports (check its `exports` block), \
                 or list the deep import in the YAML's `additionalModules` so the resolver fetches it via esm.sh \
                 instead of bundling it."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // SCSS / Sass undefined variable. Both `dart-sass` (older) and
    // `sass-embedded` (current) emit a recognisable line. The variable
    // name appears in the source-line caret block right after, but we
    // don't try to extract it, since the inline log excerpt fallback shows
    // the user the variable verbatim.
    //
    // The wording hedges ("looks like", "if you're using…") because this
    // infers intent: the most common cause is a missing `--scss-shared`, but a
    // typo'd variable in a self-contained component produces the same error.
    //
    // The compiler-name check is case-insensitive. The plugin prefix varies by
    // Vite version and preprocessor (`[plugin-vue:scss]` on the older path,
    // `[vite:css] [sass]` on current Vite 5 with sass-embedded), and matching
    // only `scss`/`Sass` missed the lowercase `[sass]` shape, which is what most
    // SCSS failures look like today.
    let log_lower = log.to_ascii_lowercase();
    if (log.contains("Undefined variable")
        || log.contains("Undefined mixin")
        || log.contains("Undefined function"))
        && (log_lower.contains("scss") || log_lower.contains("sass"))
    {
        return Some(ImportError {
            command: None,
            title: "SCSS variable, mixin or function isn't defined".to_string(),
            detail:
                "Your SCSS source references something that wasn't defined when the bundler \
                 compiled the file. If you've configured `css.preprocessorOptions.scss.additionalData` \
                 in your app's `vite.config.ts` to inject a shared variables/mixins file, the daemon \
                 won't pick that up automatically — `vite.config.ts` is not read."
                    .to_string(),
            suggestion: Some(
                "Declare the shared file(s) explicitly in your `statecraft.yaml`:\n\n\
                 scssShared:\n\
                 \x20 - ./src/styles/abstracts/_functions.scss\n\
                 \x20 - ./src/styles/abstracts/_mixins.scss\n\
                 scssLoadPaths:\n\
                 \x20 - ./src/styles\n\n\
                 Mirror what your app's own vite config injects — it is usually a LIST, and one \
                 entry only satisfies one module (functions defined but mixins undefined, or the \
                 reverse, is the signature of a partial list). Add `scssLoadPaths` when those \
                 files themselves `@use 'abstracts/x'` with a bare specifier. Otherwise the name \
                 is genuinely undefined in the component's source — fix it there."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // CSS-in-JS engine plugin packages missing. Fires when a DS's
    // source references a build-time CSS-in-JS engine (vanilla-extract,
    // Linaria, Pigment CSS, etc.) but the sidecar's `cssEngine` field
    // is unset, so the scratch toolchain doesn't install the matching
    // Vite/Babel plugin. The build either fails to resolve the
    // plugin's package (rare; only when the engineer's source imports
    // it directly) or, more commonly, succeeds with a 0KB CSS
    // bundle that throws at canvas init time. The classifier surface
    // catches the resolve-failure case so the failed row in the tray
    // can point at `--css-engine`. Each arm matches the engine's
    // signature package name to keep specificity high.
    let css_engine_signals: &[(&str, &str, &str)] = &[
        (
            "@vanilla-extract/vite-plugin",
            "vanilla-extract pipeline not configured",
            "vanilla-extract",
        ),
        ("@wyw-in-js/vite", "Linaria pipeline not configured", "linaria"),
        (
            "@pigment-css/vite-plugin",
            "Pigment CSS pipeline not configured",
            "pigment-css",
        ),
        ("@stylexjs/babel-plugin", "StyleX pipeline not configured", "stylex"),
        ("vite-plugin-stylex-dev", "StyleX pipeline not configured", "stylex"),
        ("@compiled/babel-plugin", "Compiled pipeline not configured", "compiled"),
        ("@macaron-css/vite", "Macaron pipeline not configured", "macaron"),
        ("@pandacss/postcss", "Panda CSS pipeline not configured", "panda"),
    ];
    for (pkg, title, engine_id) in css_engine_signals {
        if log.contains(pkg)
            && (log.contains("Cannot find package")
                || log.contains("Cannot find module")
                || log.contains("Could not resolve")
                || log.contains("failed to resolve import"))
        {
            return Some(ImportError {
                command: None,
                title: (*title).to_string(),
                detail: format!(
                    "The bundler tried to load `{pkg}` but it isn't in the \
                     scratch toolchain. That package is part of the {engine_id} \
                     CSS-in-JS engine — the daemon only adds it when the \
                     design system's sidecar declares `cssEngine: {engine_id}`."
                ),
                suggestion: Some(format!(
                    "Add `cssEngine: {engine_id}` to your `statecraft.yaml` and save. \
                     The next build re-installs the scratch toolchain with the \
                     plugin wired in."
                )),
                log_path: None,
            });
        }
    }

    // Panda codegen failure: the pre-`vite build` subprocess errored.
    // Distinct from "Panda plugin missing" above, because here the
    // engine is wired and the user's `panda.config.*` is broken
    // (missing preset, malformed theme, bad output dir).
    if log.contains("panda codegen") && (log.contains("Error:") || log.contains("error")) {
        return Some(ImportError {
            command: None,
            title: "Panda codegen failed".to_string(),
            detail:
                "The `panda codegen` step (run before `vite build` to produce the \
                 generated `styled-system/` directory) exited non-zero. Usually \
                 a missing preset, malformed theme, or an output-dir conflict \
                 in your `panda.config.*`."
                    .to_string(),
            suggestion: Some(
                "Open the build log for the codegen output. Run `npx panda codegen \
                 --config <your-panda-config>` from your install cwd to reproduce \
                 outside the daemon."
                    .to_string(),
            ),
            log_path: None,
        });
    }

    // Entry-level package resolution failure (#179 E1). Mature DSes whose
    // stories import the library by its own package name make the synthetic
    // entry barrel re-export from that bare package name, which Vite can't
    // resolve in an unbuilt repo: `Failed to resolve entry for package
    // "@strapi/design-system"`. This is distinct from the per-import
    // "Could not resolve" below, because the build entry itself is
    // unresolvable, so handle it first and point at the
    // entry/alias/workspace-build flags.
    if let Some(pkg) = extract_between(log, "Failed to resolve entry for package \"", "\"") {
        return Some(ImportError {
            command: None,
            title: format!("Couldn't resolve the entry for `{pkg}`"),
            detail: format!(
                "The bundle entry re-exports from `{pkg}` — the design system's own package \
                 name — but that package has no resolvable entry in the unbuilt repo (it's \
                 built/published from source, or its `exports` map doesn't point at source). \
                 When a repo's stories import the library by package name, the synthetic entry \
                 barrel inherits those bare specifiers and can't resolve them."
            ),
            suggestion: Some(format!(
                "Point the build at a real entry instead of the synthetic barrel: re-import with \
                 `--entry <repo-relative source barrel>` (check `package.json` \
                 `main`/`module`/`exports` and `src/index.*`). If `{pkg}` must be compiled first, \
                 add `--workspace-build-cmd '<your build>'`, or map the package name to its source \
                 with `--alias {pkg}=<repo-relative-path>`."
            )),
            log_path: None,
        });
    }

    // Unresolved imports. Two prefixes for the same underlying problem:
    //   - `Could not resolve "X" from "Y"` — older Rollup format.
    //   - `Rollup failed to resolve import "X" from "Y"` — current Vite/
    //     Rollup output (used by Vue projects, hardened mode, etc.).
    // Both surface the missing specifier between literal quotes.
    if let Some((spec, importer)) = extract_unresolved_import(log) {
        return Some(unresolved_import_error(spec, importer, workspace, extra_packages));
    }

    // The repo's own PostCSS config failed to load. The bundler loads a
    // root `postcss.config.{mjs,js,cjs}` through a wrapper that accepts the
    // Next.js plugin shapes, so this is a config it could not convert: a
    // `.ts` config, one in a parent folder, one that exports a function, or
    // a plugin that throws while loading.
    if let Some(at) = log.find("Failed to load PostCSS config") {
        let config = extract_between(&log[at..], "(@", ")")
            .map(|p| format!("`{p}`"))
            .unwrap_or_else(|| "the repo's PostCSS config".to_string());
        // Vite's own reason: `… config (searchPath: /repo): [TypeError] Invalid …`.
        let reason = log[at..]
            .lines()
            .next()
            .and_then(|line| line.split_once("): "))
            .map(|(_, r)| format!(" Vite said: {}.", r.trim().trim_end_matches('.')))
            .unwrap_or_default();
        return Some(ImportError {
            command: None,
            title: "The repo's PostCSS config could not be loaded".to_string(),
            detail: format!(
                "Vite found {config} and failed to load it.{reason} Statecraft converts the plugin formats Next.js accepts in a root `postcss.config.mjs`, `.js` or `.cjs`. It cannot convert a `.ts` config, a config in a parent folder, a config that exports a function, or a plugin package that is not installed."
            ),
            suggestion: Some(
                "If the config only runs Tailwind and the manifest sets `tailwind.build.mode`, Statecraft already runs Tailwind itself. Tell Vite to skip the repo's config by adding this under `build:` in statecraft.yaml:\n\n  pluginsSource: |\n    export default [{\n      name: 'ignore-repo-postcss',\n      config: () => ({ css: { postcss: { plugins: [] } } }),\n    }];\n\nIf the config runs other plugins the components need, list them in that `plugins: []` array as imported plugin functions instead.".to_string(),
            ),
            log_path: None,
        });
    }

    // Tailwind/PostCSS parse error.
    if log.contains("postcss") && log.contains("CssSyntaxError") {
        return Some(ImportError {
            command: None,
            title: "Tailwind / PostCSS parse error".to_string(),
            detail: "PostCSS couldn't parse one of your CSS files while running Tailwind.".to_string(),
            suggestion: Some(
                "Open the build log and look for the file + line number — usually a stray `@apply` against an undefined utility or a malformed `@layer` block.".to_string(),
            ),
            log_path: None,
        });
    }

    None
}

/// Build an `ImportError` for an unresolved-import case. When the
/// specifier looks alias-shaped (`@/...`, `~/...`, or any `<key>/...`
/// where `<key>` isn't a valid npm package name), the daemon almost
/// certainly needs the user to declare the alias via `--alias`. The
/// daemon doesn't read the user's `vite.config.ts` (per "ask, don't
/// detect"), so app-level `resolve.alias` entries have to be supplied
/// explicitly.
///
/// When the specifier matches `<workspace-member>` or
/// `<workspace-member>/<subpath>`, surface a workspace-build-cmd hint
/// instead of the generic `npm install <spec>`, which 404s for
/// subpaths and is wrong-shaped for whole workspace packages.
fn unresolved_import_error(
    spec: &str,
    importer: Option<&str>,
    workspace: Option<&WorkspaceRoot>,
    extra_packages: &BTreeSet<String>,
) -> ImportError {
    // Issue #263. The specifier is declared in `build.extraPackages`, so it
    // was installed into the scratch and the fallback resolver offered the
    // scratch copy to this importer, and resolution still failed. Every
    // remediation below is therefore wrong here: the package is not missing
    // from the manifest, and it is not an alias. Say what actually remains.
    if extra_packages.contains(package_name_of(spec)) {
        let pkg = package_name_of(spec);
        let subpath_note = if pkg != spec {
            format!(
                " The import is a subpath (`{spec}`), not the package root, so the \
                 installed version may simply not ship `{}`.",
                &spec[pkg.len()..],
            )
        } else {
            String::new()
        };
        return ImportError {
            command: None,
            title: format!("`{spec}` couldn't be resolved, and it IS in `extraPackages`"),
            detail: format!(
                "`{pkg}` is declared in `build.extraPackages`, so it was installed \
                 into the build scratch and offered to {} as a fallback — and the \
                 import still didn't resolve.{subpath_note}",
                match importer {
                    Some(i) => format!("`{i}`"),
                    None => "the importer".to_string(),
                },
            ),
            suggestion: Some(format!(
                "The package is installed; something about the specifier or the range \
                 is wrong. Check, in order: the spelling of `{pkg}` in `extraPackages`; \
                 whether the range you pinned installs a version that actually exports \
                 `{spec}`; and whether `{pkg}` is one of the build's externals (a peer \
                 like `vue` resolves through the iframe importmap at render time and is \
                 deliberately never served from the scratch, so listing it in \
                 `extraPackages` has no effect)."
            )),
            log_path: None,
        };
    }
    // Issue #280. Until this shipped, a `kind: live` build externalised these
    // and the canvas supplied them from its own importmap — so a repo that
    // imported one without depending on it built green. It no longer does, and
    // rollup's message names the specifier and none of that history. This arm
    // is the whole cost of the change made legible; without it the reporter
    // sees a package that used to work, with nothing saying what moved.
    //
    // Matched on the package root, so a subpath import (`@emotion/react/jsx-runtime`)
    // lands here too rather than falling through to the generic advice.
    if super::bundler::react_dropped_externals()
        .iter()
        .any(|s| s == package_name_of(spec))
    {
        let pkg = package_name_of(spec);
        return ImportError {
            command: None,
            title: format!("`{spec}` is no longer supplied by the canvas"),
            detail: format!(
                "The canvas used to hand every design system its own pinned copy of \
                 `{pkg}`, so a repo could import it without depending on it. A \
                 `kind: live` design system now uses the version its own repo \
                 resolved — which is why {} could not resolve it: nothing in the \
                 repo installs it.",
                match importer {
                    Some(i) => format!("`{i}`"),
                    None => "the importer".to_string(),
                },
            ),
            suggestion: Some(format!(
                "Add `{pkg}` to the dependencies of the package the build installs \
                 from (the one `install.installCwd` points at, or the repo root), then \
                 save — the build re-runs on the manifest's next change.\n\n\
                 If you cannot add it, pin it instead and the canvas will supply it \
                 again:\n\n\
                 \x20 peers:\n\
                 \x20   - specifier: \"{pkg}\"\n\
                 \x20     url: \"https://esm.sh/{pkg}@<exact-version>\"\n\n\
                 The url must be on `https://esm.sh/` — the canvas CSP allows scripts \
                 from nowhere else. Mark the framework external \
                 (`?external=react,react-dom`) so the peer shares the frame's React \
                 rather than loading a second copy."
            )),
            log_path: None,
        };
    }
    if let Some(alias_key) = looks_like_alias(spec) {
        return ImportError {
            command: None,
            title: format!("Couldn't resolve `{spec}` (looks like a Vite alias)"),
            detail: format!(
                "The bundler couldn't resolve `{spec}`. The first segment (`{alias_key}`) \
                 looks like a Vite alias, not an npm package — and the daemon doesn't \
                 read your app's `vite.config.ts`, so `resolve.alias` entries have to be \
                 declared explicitly."
            ),
            suggestion: Some(format!(
                "Add it to the `aliases:` block of your `statecraft.yaml` and save — the \
                 manifest is the edit surface, there is no `update` verb:\n\n\
                 \x20 aliases:\n\
                 \x20   - name: \"{alias_key}\"\n\
                 \x20     path: ./src        # most commonly `@` -> ./src\n\n\
                 If the target does not exist in the repo — a framework virtual module, or \
                 a module that cannot run standalone — use `source:` instead of `path:` and \
                 write the module inline; it is synthesised into the build scratch rather \
                 than into your working tree. On a first registration you can also pass \
                 `--alias {alias_key}=<repo-relative-path>`."
            )),
            log_path: None,
        };
    }
    if let Some(workspace) = workspace {
        if let Some(member) = match_workspace_member(spec, workspace) {
            return workspace_subpath_error(spec, member, workspace);
        }
    }
    if looks_like_local_path(spec) {
        // The "missing dependency" framing is wrong for relative paths. A
        // dotted-relative specifier is unambiguously a file the project owns,
        // not an npm package the user forgot to install. The most common
        // failure shape here is a build-time generated file (Nuxt prepare,
        // husky install, patch-package, custom codegen) where the project's
        // `postinstall` produces the file and the daemon's default of
        // `run_install_scripts: false` skipped that step. Real example:
        // icones imports `./collections-info.json` generated by its
        // `postinstall` (`esno scripts/prepare.ts`).
        return ImportError {
            command: None,
            title: format!("`{spec}` couldn't be resolved"),
            detail: format!(
                "The bundler tried to import `{spec}` — a relative path, not an npm \
                 package — but no file exists at that location. The most common cause \
                 is a build-time generated file: the project's `postinstall` (or \
                 similar lifecycle script) creates it, and the daemon doesn't run \
                 install scripts by default for security reasons."
            ),
            suggestion: Some(format!(
                "If your project has a `postinstall` that generates `{spec}` (common in \
                 codebases using Nuxt's `nuxt prepare`, husky, patch-package, or any \
                 custom codegen), set `install.runInstallScripts: true` in \
                 `statecraft.yaml` and run `statecraft design-system rebuild \
                 <workspace>/<slug>`. Otherwise check whether the file is committed \
                 to the repo or genuinely missing."
            )),
            log_path: None,
        };
    }
    // Name the importer (issue #263). Which file asked separates "the repo
    // is missing a dependency" from "the repo has it transitively and pnpm
    // won't expose it", and the two have different fixes. The fix for the
    // second is `extraPackages`, which this message never used to mention.
    let from_clause = match importer {
        Some(i) => format!(" Imported by `{i}`."),
        None => String::new(),
    };
    // Name the user's own package manager, and the workspace member that did
    // the importing. This hint used to end `npm install <pkg>` unconditionally.
    // In a pnpm workspace that is wrong twice over: it installs into the root
    // rather than the package that imports it, and npm 7+ writes a
    // `package-lock.json` beside the existing `pnpm-lock.yaml` (and rewrites a
    // `yarn.lock` it finds) — the same lockfile damage `LockfileGuard` exists
    // to undo on our own installs. Reported from a real pnpm monorepo import.
    let install_hint = match workspace.and_then(|ws| ws.package_manager.map(|pm| (ws, pm))) {
        Some((ws, pm)) => format!(
            "install it where it is imported ({})",
            add_command_example(pm, package_name_of(spec), importer, ws),
        ),
        // No workspace, or a workspace that does not declare its package
        // manager. Do not say "npm": guessing wrong is the defect this avoids.
        None => format!(
            "install `{}` with the repo's own package manager",
            package_name_of(spec),
        ),
    };
    ImportError {
        command: None,
        title: format!("`{spec}` couldn't be resolved"),
        detail: format!(
            "The bundler tried to import `{spec}` but it isn't in your project's \
             dependencies.{from_clause}"
        ),
        suggestion: Some(format!(
            "If the repo depends on `{}` only TRANSITIVELY, pnpm's strict layout won't \
             resolve it and the package is on disk but invisible — declare it in \
             `build.extraPackages` (`{}: \"<semver range>\"`), which installs it into \
             the build scratch and serves it to any importer the repo can't satisfy. \
             Otherwise {install_hint} and run `statecraft design-system rebuild \
             <workspace>/<slug>`, or add `{spec}` to the \
             `additionalModules` section of the generated YAML.",
            package_name_of(spec),
            package_name_of(spec),
        )),
        log_path: None,
    }
}

/// An add-a-dependency command for the user's own package manager, scoped to
/// the workspace member that did the importing.
///
/// Falls back to the root form when the importing file isn't inside a member,
/// which is the honest answer — a root-level import belongs to the root
/// package.
fn add_command_example(
    pm: super::bundler::PackageManager,
    pkg: &str,
    importer: Option<&str>,
    workspace: &WorkspaceRoot,
) -> String {
    use super::bundler::PackageManager;
    let member = importer.and_then(|i| member_owning_path(i, workspace));
    match (pm, member) {
        (PackageManager::Pnpm, Some(m)) => format!("`pnpm add --filter {m} {pkg}`"),
        (PackageManager::Pnpm, None) => format!("`pnpm add -w {pkg}`"),
        (PackageManager::Yarn, Some(m)) => format!("`yarn workspace {m} add {pkg}`"),
        (PackageManager::Yarn, None) => format!("`yarn add {pkg}`"),
        (PackageManager::Npm, Some(m)) => format!("`npm install {pkg} --workspace {m}`"),
        (PackageManager::Npm, None) => format!("`npm install {pkg}`"),
        (PackageManager::Bun, Some(m)) => format!("`bun add --filter {m} {pkg}`"),
        (PackageManager::Bun, None) => format!("`bun add {pkg}`"),
    }
}

/// The workspace member whose directory contains `path`, by longest matching
/// directory prefix. `None` when the file sits above every member.
///
/// `importer` arrives as whatever rollup reported — absolute on some paths,
/// repo-relative on others — so this compares against the member's directory
/// relative to the workspace root and matches either shape.
fn member_owning_path<'a>(path: &str, workspace: &'a WorkspaceRoot) -> Option<&'a str> {
    let norm = path.replace('\\', "/");
    let mut best: Option<(&str, usize)> = None;
    for (name, member) in &workspace.members {
        let rel = member.dir.strip_prefix(&workspace.root).unwrap_or(&member.dir);
        let rel = rel.to_string_lossy().replace('\\', "/");
        let rel = rel.trim_matches('/');
        if rel.is_empty() {
            continue;
        }
        // Anchor on a path-segment boundary so `packages/ui` can't claim
        // `packages/ui-kit`.
        let inside = norm.starts_with(&format!("{rel}/")) || norm.contains(&format!("/{rel}/"));
        if inside && best.is_none_or(|(_, len)| rel.len() > len) {
            best = Some((name.as_str(), rel.len()));
        }
    }
    best.map(|(name, _)| name)
}

/// The package half of a bare specifier: `defu/x` -> `defu`,
/// `@scope/pkg/sub` -> `@scope/pkg`. Mirrors `scPackageNameOf` in the
/// generated Vite config, so the error and the fallback resolver agree on
/// what "the package" is for a subpath import.
fn package_name_of(spec: &str) -> &str {
    let mut parts = spec.split('/');
    let first = parts.next().unwrap_or("");
    if first.starts_with('@') {
        match parts.next() {
            Some(second) => &spec[..first.len() + 1 + second.len()],
            None => spec,
        }
    } else {
        first
    }
}

/// Match `spec` against a workspace member by either exact name
/// (`@plane/propel`) or subpath (`@plane/propel/tooltip`). Returns the
/// member when one matches, so the caller can surface a workspace-build
/// hint instead of the generic install-it path. Plane round-4 trial: the
/// resolution error pointed at `@plane/propel/tooltip`; the generic
/// hint suggested `npm install @plane/propel/tooltip`, which 404s.
fn match_workspace_member<'a>(spec: &str, workspace: &'a WorkspaceRoot) -> Option<&'a WorkspaceMember> {
    workspace.members.iter().find_map(|(name, member)| {
        if spec == name {
            return Some(member);
        }
        // `<name>/<rest>`: the slash anchor avoids matching `<name>X` for some
        // other package whose name happens to start with this member's.
        let rest = spec.strip_prefix(name)?;
        if rest.starts_with('/') {
            Some(member)
        } else {
            None
        }
    })
}

/// Build the workspace-aware unresolved-import error.
fn workspace_subpath_error(
    spec: &str,
    member: &WorkspaceMember,
    workspace: &WorkspaceRoot,
) -> ImportError {
    let name = &member.name;
    let dir_display = member
        .dir
        .strip_prefix(&workspace.root)
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| member.dir.display().to_string());
    let build_example = match workspace.package_manager {
        Some(pm) => format!("example for this repo: `{}`", build_command_example(pm, name)),
        None => format!("use the command the repo uses to build `{name}`"),
    };
    let detail = if spec == name {
        format!(
            "The bundler couldn't resolve `{spec}`. That's a workspace package in this \
             monorepo (at `{dir_display}`), and its `main` / `exports` map almost \
             certainly points at unbuilt `./dist/...`. The daemon ran your install but \
             didn't trigger a workspace build pass."
        )
    } else {
        format!(
            "The bundler couldn't resolve `{spec}` — that's a subpath of the workspace \
             package `{name}` (at `{dir_display}`). Workspace packages publish via their \
             `package.json` `exports` map, which often points at unbuilt `./dist/...` \
             files. The daemon ran your install but didn't trigger a workspace build pass."
        )
    };
    ImportError {
        command: None,
        title: format!("`{spec}` couldn't be resolved (workspace sibling)"),
        detail,
        suggestion: Some(format!(
            "Two options (edit your `statecraft.yaml` and save):\n\
             1. Build the sibling first by setting `install.workspaceBuildCommand` — \
             {build_example}.\n\
             2. Alias `{name}` to its source by adding to the `aliases:` block: \
             `- name: {name}` / `  path: {dir_display}/src` (skips the build, but only \
             works if the sibling's source is consumable as-is)."
        )),
        log_path: None,
    }
}

/// Compose a workspace-build command example for the user's package
/// manager. Format mirrors the existing
/// `workspace::build_command_for` helper but keyed by a single
/// package name (the unresolved-spec case) rather than a list of
/// unbuilt siblings.
fn build_command_example(pm: super::bundler::PackageManager, pkg: &str) -> String {
    use super::bundler::PackageManager;
    match pm {
        PackageManager::Pnpm => format!("pnpm --filter {pkg}... build"),
        PackageManager::Yarn => format!("yarn workspaces foreach --topological --include {pkg} run build"),
        PackageManager::Npm => format!("npm run build --workspace {pkg}"),
        PackageManager::Bun => format!("bun run --filter {pkg} build"),
    }
}

/// Returns `Some(alias_key)` when the specifier looks like a Vite alias
/// rather than an npm package. Catches:
///   - `@/foo`  → key `@`
///   - `~/foo`  → key `~`
///   - `#imports`, `#build/x` → key is the whole specifier. A leading `#`
///     is either a Node subpath import declared in a `package.json`
///     `imports` map or a framework virtual module (Nuxt's `#imports` /
///     `#build/*`, Quasar's `#q-app`). Neither is installable, so the
///     generic hint tells the author to `npm install #imports`, which is
///     not a thing. These almost always want `aliases[].source` rather
///     than a path, since the module doesn't exist on disk.
///   - `@scope/name.ext`: a two-segment scoped specifier whose second
///     segment ends in a source-file extension. A package's own entry is
///     imported as `@scope/pkg`, and a subpath as `@scope/pkg/file.js`
///     (three segments); two segments ending in `.js`/`.ts`/`.vue`/… is
///     an alias prefix with a filename behind it. Real example:
///     TeyvatGuide aliases `@req/` to `/src/request/`, and `@req/bbsReq.js`
///     was drawing `npm install @req/bbsReq.js`.
///
/// A plain two-segment `@scope/pkg` deliberately falls through to the generic
/// "install it" hint. A real scope and an alias cannot be told apart from the
/// string alone, and "install it" is right almost every time.
fn looks_like_alias(spec: &str) -> Option<&str> {
    if spec.starts_with("@/") {
        return Some("@");
    }
    if spec.starts_with('~') {
        // `~/foo` is the classic alias; `~icons/ri/x` is unplugin-icons'
        // virtual prefix (halo). npm package names may not begin with `~`
        // at all, so the whole family is decidable: never installable.
        // Key is `~` for the plain alias and the prefix segment otherwise,
        // which is the shape `aliases:` wants either way.
        return Some(if spec.starts_with("~/") {
            "~"
        } else {
            spec.split('/').next().unwrap_or("~")
        });
    }
    if spec.starts_with('#') {
        return Some(spec);
    }
    if let Some(rest) = spec.strip_prefix('@') {
        let mut segments = rest.split('/');
        let scope = segments.next().unwrap_or_default();
        let name = segments.next().unwrap_or_default();
        let is_two_segment = segments.next().is_none();
        if is_two_segment
            && !scope.is_empty()
            && SOURCE_FILE_EXTENSIONS.iter().any(|ext| name.ends_with(ext))
        {
            // `@req` — the alias key, without the filename behind it.
            return Some(&spec[..scope.len() + 1]);
        }
    }
    None
}

/// Extensions that mark a specifier's last segment as a file rather than a
/// package name. Deliberately source formats only: a package may legally be
/// named `lodash.merge`, but nobody imports one as `@scope/thing.vue`.
const SOURCE_FILE_EXTENSIONS: &[&str] = &[
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".json",
    ".css", ".scss", ".sass", ".less", ".styl",
];

/// Specifier is an unambiguous filesystem path rather than an npm package. npm
/// packages never start with `./`, `../` or `/`, so those prefixes mean the
/// bundler is looking for a file on disk that doesn't exist rather than a
/// dependency that wasn't installed.
fn looks_like_local_path(spec: &str) -> bool {
    spec.starts_with("./") || spec.starts_with("../") || spec.starts_with('/')
}

/// Pull the unresolved specifier and the file that imported it out of a
/// build log. Rollup prints both halves on one line, in two spellings:
///
/// ```text
/// Could not resolve "X" from "Y"
/// [vite]: Rollup failed to resolve import "X" from "Y"
/// ```
///
/// Until issue #263 only the specifier was read, and the resulting message
/// ("it isn't in your project's dependencies") was true of every cause and
/// distinguished none of them. The importer says where resolution was
/// attempted from, which separates a package the scratch can supply from one
/// it cannot.
///
/// Scanned per line rather than as two independent whole-log searches, so a
/// log carrying several failures pairs each specifier with its own importer
/// instead of gluing the first of one to the first of the other.
fn extract_unresolved_import(log: &str) -> Option<(&str, Option<&str>)> {
    for line in log.lines() {
        let spec = extract_between(line, "Could not resolve \"", "\"")
            .or_else(|| extract_between(line, "failed to resolve import \"", "\""));
        let Some(spec) = spec else { continue };
        // `from "…"` is optional: some rollup phrasings omit it, and a missing
        // importer should not cost us the specifier.
        let importer = extract_between(line, "\" from \"", "\"");
        return Some((spec, importer));
    }
    None
}

fn extract_between<'a>(src: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let s = src.find(start)? + start.len();
    let rest = &src[s..];
    let e = rest.find(end)?;
    Some(&rest[..e])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    #[test]
    fn a_postcss_config_vite_rejects_names_the_file_and_the_bypass() {
        // The Vite message from a Next.js `postcss.config.mjs` whose plugins
        // are plain package names. It previously fell through to the generic
        // "Vite build failed" advice, which named none of this.
        let log = "error during build:\n[vite:css] Failed to load PostCSS config (searchPath: /repo): [TypeError] Invalid PostCSS Plugin found at: plugins[0]\n\n(@/repo/postcss.config.mjs)\nTypeError: Invalid PostCSS Plugin found at: plugins[0]\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("PostCSS config"), "got {}", err.title);
        assert!(err.detail.contains("`/repo/postcss.config.mjs`"), "got {}", err.detail);
        assert!(
            err.detail.contains("Vite said: [TypeError] Invalid PostCSS Plugin found at: plugins[0]."),
            "got {}",
            err.detail
        );
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("pluginsSource"), "{suggestion}");
        assert!(suggestion.contains("css: { postcss: { plugins: [] } }"), "{suggestion}");
    }

    #[test]
    fn a_dropped_host_pin_says_what_moved() {
        // Issue #280. These built green while the canvas supplied them, so the
        // message has to name the change, not just the missing package —
        // otherwise the reporter is looking at a package that worked last week
        // with nothing to explain it.
        for spec in ["styled-components", "clsx", "@emotion/react"] {
            let log = format!(
                "=== stderr ===\n[vite]: Rollup failed to resolve import \"{spec}\" from \"/repo/src/Button.tsx\".\n"
            );
            let err = classify(&log, None, &BTreeSet::new()).expect("should classify");
            assert!(
                err.title.contains("no longer supplied by the canvas"),
                "{spec}: {}",
                err.title,
            );
            let suggestion = err.suggestion.unwrap();
            // Both ways out, in order: declare it, or pin it back.
            assert!(suggestion.contains("dependencies"), "{spec}: {suggestion}");
            assert!(suggestion.contains("peers:"), "{spec}: {suggestion}");
            assert!(suggestion.contains("esm.sh"), "{spec}: {suggestion}");
        }
    }

    #[test]
    fn a_dropped_host_pin_matches_on_the_package_root() {
        // A subpath import of a dropped package is the same cause, and the
        // generic advice below would be wrong for it too.
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"@emotion/react/jsx-runtime\" from \"/repo/src/a.tsx\".\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("no longer supplied"), "got {}", err.title);
    }

    #[test]
    fn an_identity_pin_is_not_reported_as_dropped() {
        // `react` is still externalised, so an unresolved `react` is a
        // different problem and must not get the #280 message.
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"react\" from \"/repo/src/a.tsx\".\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(!err.title.contains("no longer supplied"), "got {}", err.title);
    }

    #[test]
    fn an_ordinary_missing_dependency_still_gets_the_generic_message() {
        // The load-bearing negative. Without it the #280 arm could be a
        // blanket rewrite of every unresolved-import error and the two
        // positive tests above would still pass.
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"lodash-es\" from \"/repo/src/a.tsx\".\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(!err.title.contains("no longer supplied"), "got {}", err.title);
    }

    #[test]
    fn extra_packages_still_wins_over_the_dropped_host_pin_arm() {
        // If the author already declared it and it STILL failed, that arm's
        // advice is the more specific one. Ordering pinned, not incidental.
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"clsx\" from \"/repo/src/a.tsx\".\n";
        let declared: BTreeSet<String> = ["clsx".to_string()].into_iter().collect();
        let err = classify(log, None, &declared).expect("should classify");
        assert!(err.title.contains("extraPackages"), "got {}", err.title);
    }

    #[test]
    fn a_hash_specifier_is_an_alias_not_a_package() {
        // `#imports` / `#build/*` / `#q-app` are Node subpath imports or
        // framework virtual modules. The generic arm told the author to
        // `npm install #imports`, which is not a thing.
        for spec in ["#imports", "#build/nuxt-icon-client-bundle", "#q-app"] {
            let log = format!(
                "=== stderr ===\n[vite]: Rollup failed to resolve import \"{spec}\" from \"/repo/src/a.vue\".\n"
            );
            let err = classify(&log, None, &BTreeSet::new()).expect("should classify");
            let suggestion = err.suggestion.unwrap();
            assert!(suggestion.contains("aliases:"), "{spec}: {suggestion}");
            assert!(suggestion.contains("source:"), "{spec}: {suggestion}");
            assert!(!suggestion.contains("npm install"), "{spec}: {suggestion}");
        }
    }

    #[test]
    fn a_tilde_prefixed_virtual_module_is_an_alias() {
        // `~icons/ri/account-circle-line` is unplugin-icons' virtual prefix
        // (halo). npm names cannot start with `~`, so nothing here is ever
        // installable.
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"~icons/ri/account-circle-line\" from \"/repo/a.vue\".\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("\"~icons\""), "got {suggestion}");
        assert!(!suggestion.contains("npm install ~"), "got {suggestion}");
    }

    #[test]
    fn a_scoped_specifier_ending_in_a_source_file_is_an_alias() {
        // TeyvatGuide aliases `@req/` to `/src/request/`. A package's own
        // entry is `@scope/pkg`; a subpath is `@scope/pkg/file.js`. Two
        // segments ending in `.js` is neither.
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"@req/bbsReq.js\" from \"/repo/src/a.vue\".\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("\"@req\""), "got {suggestion}");
        assert!(!suggestion.contains("npm install @req"), "got {suggestion}");
    }

    #[test]
    fn a_real_scoped_package_still_says_install_it() {
        // The conservative half of the heuristic: we cannot tell a real
        // scope from an alias by the string alone, and for a plain
        // two-segment specifier "install it" is right almost every time.
        for spec in ["@vueuse/core", "@nuxt/ui", "@scope/pkg/deep/file.js"] {
            let log = format!(
                "=== stderr ===\n[vite]: Rollup failed to resolve import \"{spec}\" from \"/repo/src/a.vue\".\n"
            );
            let err = classify(&log, None, &BTreeSet::new()).expect("should classify");
            let suggestion = err.suggestion.unwrap();
            assert!(suggestion.contains("install"), "{spec}: {suggestion}");
            assert!(!suggestion.contains("aliases:"), "{spec}: {suggestion}");
        }
    }

    #[test]
    fn classifies_modern_rollup_prefix() {
        // The exact shape Vite 5 / Rollup 4 emit on a missing import.
        let log = r#"
=== stderr ===
[vite]: Rollup failed to resolve import "@/i18n/lang/en.json" from "/repo/src/frame.vue".
"#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("@/i18n/lang/en.json"), "got {}", err.title);
        // Alias-shaped → suggestion mentions --alias.
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("--alias"), "got {suggestion}");
        assert!(suggestion.contains("@="), "got {suggestion}");
    }

    #[test]
    fn classifies_older_could_not_resolve_prefix() {
        let log = r#"Could not resolve "lodash-es" from "src/utils.ts""#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("lodash-es"), "got {}", err.title);
        // Non-alias-shaped → suggestion is "install it".
        let suggestion = err.suggestion.unwrap();
        assert!(
            suggestion.contains("install `lodash-es` with the repo's own package manager"),
            "got {suggestion}"
        );
        assert!(!suggestion.contains("--alias"), "got {suggestion}");
    }

    #[test]
    fn alias_hint_handles_tilde_prefix() {
        let log = r#"Rollup failed to resolve import "~/styles/theme.scss" from "src/Card.vue""#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("--alias ~="), "got {suggestion}");
    }

    #[test]
    fn classifies_entry_for_package_resolution_failure() {
        // #179 E1: a self-referential DS barrel whose entry re-exports the
        // library's own package name. Distinct from the per-import unresolved
        // shapes above; it has to point at --entry / --alias rather than at
        // "npm install".
        let log = r#"
error during build:
Error: Failed to resolve entry for package "@strapi/design-system". The package may have incorrect main/module/exports specified in its package.json.
"#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("@strapi/design-system"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("--entry"), "got {suggestion}");
        assert!(suggestion.contains("--alias @strapi/design-system="), "got {suggestion}");
        // Must not be misrouted to the generic "npm install" remedy.
        assert!(!suggestion.contains("npm install"), "got {suggestion}");
    }

    #[test]
    fn relative_path_imports_point_at_install_scripts_not_npm_install() {
        // A dotted-relative specifier means a file on disk rather than an
        // npm package, most often a build-time generated file the project's
        // `postinstall` would have produced if install scripts were on.
        // Real example: icones' `./collections-info.json` from
        // `esno scripts/prepare.ts`.
        let log = r#"Could not resolve "./collections-info.json" from "src/store/loaded.ts""#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(
            err.title.contains("./collections-info.json"),
            "got {}",
            err.title
        );
        let suggestion = err.suggestion.unwrap();
        assert!(
            suggestion.contains("install.runInstallScripts"),
            "got {suggestion}"
        );
        // The old "npm install ./collections-info.json" advice was
        // misleading, since relative paths aren't npm-installable.
        assert!(
            !suggestion.contains("npm install ./"),
            "got {suggestion}"
        );
        // And it's not an alias case either.
        assert!(!suggestion.contains("--alias"), "got {suggestion}");
    }

    #[test]
    fn parent_relative_and_absolute_paths_also_classified_as_local() {
        for spec in ["../shared/data.json", "/repo/generated/icons.json"] {
            let log = format!(r#"Could not resolve "{spec}" from "src/foo.ts""#);
            let err = classify(&log, None, &BTreeSet::new()).expect("should classify");
            let suggestion = err.suggestion.unwrap();
            assert!(
                suggestion.contains("install.runInstallScripts"),
                "spec={spec}, got {suggestion}"
            );
        }
    }

    #[test]
    fn npm_scoped_imports_get_install_hint_not_alias_hint() {
        // `@vueuse/core` is a real scoped package and must not be
        // mis-classified as an alias.
        let log = r#"Could not resolve "@vueuse/core" from "src/foo.ts""#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        assert!(!suggestion.contains("--alias"), "got {suggestion}");
        assert!(
            suggestion.contains("install `@vueuse/core` with the repo's own package manager"),
            "got {suggestion}"
        );
    }

    #[test]
    fn returns_none_for_unrecognised_log() {
        // The fallback path (inline log excerpt) handles this; the
        // classifier returning None is the contract.
        assert!(classify("some unrelated build noise", None, &BTreeSet::new()).is_none());
    }

    #[test]
    fn classifies_node_oom() {
        let log = "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.to_lowercase().contains("memory"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("max-old-space-size"), "got {suggestion}");
    }

    #[test]
    fn classifies_native_binding_mismatch_self_register() {
        let log = "Error: Module did not self-register: 'fsevents.node'";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.to_lowercase().contains("native binding"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("node_modules"), "got {suggestion}");
        assert!(suggestion.contains("statecraft-live-build"), "got {suggestion}");
    }

    #[test]
    fn classifies_native_binding_mismatch_node_module_version() {
        let log = "Error: The module 'foo.node' was compiled against a different Node.js version using NODE_MODULE_VERSION 108";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.to_lowercase().contains("native binding"), "got {}", err.title);
    }

    #[test]
    fn classifies_subpath_not_in_exports() {
        let log = r#"Error: Package subpath './styles' is not defined by "exports" in /node_modules/@some/pkg/package.json"#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("./styles"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("additionalModules"), "got {suggestion}");
    }

    #[test]
    fn classifies_vanilla_extract_missing() {
        // Affine's case (the Issue #29 motivator). With cssEngine unset
        // the bundler doesn't install @vanilla-extract/vite-plugin, and
        // Vite errors trying to resolve it.
        let log =
            r#"Cannot find package '@vanilla-extract/vite-plugin' imported from /scratch/vite.config.mjs"#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.to_lowercase().contains("vanilla-extract"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(
            suggestion.contains("cssEngine: vanilla-extract"),
            "got {suggestion}",
        );
    }

    #[test]
    fn classifies_pigment_missing_via_resolve_failure() {
        let log = r#"Could not resolve "@pigment-css/vite-plugin" from "vite.config.mjs""#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("Pigment CSS"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("pigment-css"), "got {suggestion}");
    }

    #[test]
    fn classifies_panda_codegen_failure() {
        // Panda CLI prints its own error block on bad config.
        let log = "panda codegen\nError: Cannot find preset \"@pandacss/preset-base\"";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("Panda codegen"), "got {}", err.title);
    }

    #[test]
    fn classifies_undefined_scss_variable() {
        let log = "[plugin-vue:scss] Undefined variable.\n   ╷\n12 │   border-radius: $radius;\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.to_lowercase().contains("scss"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        // Points at the manifest field rather than the removed CLI flag.
        assert!(suggestion.contains("scssShared:"), "got {suggestion}");
        // Hedged language: we don't assert the user has a shared file.
        let detail = err.detail;
        assert!(
            detail.contains("If you've configured") || detail.contains("won't pick that up"),
            "got {detail}"
        );
    }

    /// Issue #249: an incomplete `scssShared` list produces "Undefined mixin"
    /// rather than "Undefined variable". The diagnosis is the same, and the
    /// arm has to catch it or the agent gets the generic build-failure
    /// fallback.
    #[test]
    fn classifies_undefined_scss_mixin_and_function() {
        for log in [
            "[vite:css] [sass] Undefined mixin.\n   ╷\n8 │   @include focus-ring;\n",
            "[vite:css] [sass] Undefined function.\n   ╷\n8 │   duration('fast');\n",
        ] {
            let err = classify(log, None, &BTreeSet::new()).expect("should classify");
            let suggestion = err.suggestion.unwrap();
            assert!(suggestion.contains("scssLoadPaths"), "got {suggestion}");
        }
    }

    #[test]
    fn scss_pattern_is_specific_enough_not_to_swallow_unrelated_logs() {
        // A normal "Undefined" anywhere in the log shouldn't trigger the
        // SCSS hint; only the precise sass error shape does. This guards
        // against the pattern over-matching, e.g. a JS error message
        // containing the word "Undefined".
        assert!(classify("Some unrelated message: Undefined behaviour reported.", None, &BTreeSet::new()).is_none());
    }

    #[test]
    fn ordering_oom_wins_over_unresolved_import() {
        // If both patterns appear in the log (rare in practice but
        // possible if the build prints multiple stages), the more
        // specific OOM diagnosis must win.
        let log = "JavaScript heap out of memory\nLater on:\nCould not resolve \"foo\" from \"bar\"";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.to_lowercase().contains("memory"), "got {}", err.title);
    }

    /// Build a minimal `WorkspaceRoot` fixture so the workspace-aware
    /// branches in `unresolved_import_error` can be exercised without
    /// touching the filesystem. `Plane` round-4 trial style: one
    /// scoped sibling package with a `dist/` entry that doesn't
    /// exist on disk.
    fn fake_workspace_with(name: &str, dir_relative: &str) -> WorkspaceRoot {
        use super::super::bundler::PackageManager;
        let root = PathBuf::from("/repo");
        let mut members = BTreeMap::new();
        members.insert(
            name.to_string(),
            WorkspaceMember {
                name: name.to_string(),
                dir: root.join(dir_relative),
                entry_abs: Some(root.join(dir_relative).join("dist/index.js")),
            },
        );
        WorkspaceRoot {
            root,
            package_manager: Some(PackageManager::Pnpm),
            members,
        }
    }

    #[test]
    fn workspace_subpath_hint_replaces_install_for_known_sibling() {
        // Plane reproduction: `@plane/propel/tooltip` is unresolved.
        // The repo declares `@plane/propel` as a workspace member.
        // Hint should mention workspace-build-cmd, not npm install.
        let workspace = fake_workspace_with("@plane/propel", "packages/propel");
        let log = r#"Rollup failed to resolve import "@plane/propel/tooltip" from "src/avatar.tsx""#;
        let err = classify(log, Some(&workspace), &BTreeSet::new()).expect("should classify");
        assert!(
            err.title.contains("@plane/propel/tooltip"),
            "title: {}",
            err.title
        );
        let suggestion = err.suggestion.unwrap();
        assert!(
            suggestion.contains("install.workspaceBuildCommand"),
            "missing workspace-build-cmd: {suggestion}"
        );
        assert!(
            suggestion.contains("@plane/propel"),
            "missing pkg name: {suggestion}"
        );
        assert!(
            suggestion.contains("packages/propel"),
            "missing dir path: {suggestion}"
        );
        // The misleading `npm install @plane/propel/tooltip` has to be gone.
        assert!(
            !suggestion.contains("npm install @plane/propel/tooltip"),
            "regression: {suggestion}"
        );
    }

    #[test]
    fn workspace_match_handles_exact_package_name() {
        // Bare `@plane/propel` (no subpath) is still a workspace hit.
        let workspace = fake_workspace_with("@plane/propel", "packages/propel");
        let log = r#"Could not resolve "@plane/propel" from "src/avatar.tsx""#;
        let err = classify(log, Some(&workspace), &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("install.workspaceBuildCommand"), "got {suggestion}");
    }

    #[test]
    fn workspace_match_anchors_on_slash() {
        // `@plane/propelfoo` must not match the `@plane/propel` member,
        // which a naive starts_with check would let through.
        let workspace = fake_workspace_with("@plane/propel", "packages/propel");
        let log = r#"Could not resolve "@plane/propelfoo" from "src/avatar.tsx""#;
        let err = classify(log, Some(&workspace), &BTreeSet::new()).expect("should classify");
        // Falls through to generic install hint.
        let suggestion = err.suggestion.unwrap();
        // The workspace is pnpm, so the generic hint names pnpm — never
        // `npm install`, which in a pnpm workspace writes a conflicting
        // `package-lock.json` beside the `pnpm-lock.yaml`.
        assert!(suggestion.contains("pnpm add"), "got {suggestion}");
        assert!(suggestion.contains("@plane/propelfoo"), "got {suggestion}");
        assert!(!suggestion.contains("npm install"), "got {suggestion}");
        assert!(!suggestion.contains("--workspace-build-cmd"), "got {suggestion}");
    }

    #[test]
    fn a_pnpm_workspace_gets_a_filtered_add_not_npm_install() {
        // 4 July import feedback: `vue-i18n` was a dev/peer dep missing from
        // `node_modules` in a pnpm workspace, and this hint said `npm install
        // vue-i18n`. That installs into the wrong package and drops a
        // `package-lock.json` beside the `pnpm-lock.yaml`.
        let workspace = fake_workspace_with("@acme/web", "packages/web");
        let log = r#"Could not resolve "vue-i18n" from "packages/web/src/main.ts""#;
        let err = classify(log, Some(&workspace), &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        assert!(
            suggestion.contains("pnpm add --filter @acme/web vue-i18n"),
            "got {suggestion}"
        );
        assert!(!suggestion.contains("npm install"), "got {suggestion}");
    }

    #[test]
    fn member_owning_path_anchors_on_a_segment_boundary() {
        // `packages/ui` must not claim a file under `packages/ui-kit`, or the
        // hint names the wrong package to install into.
        let ws = fake_workspace_with("@acme/ui", "packages/ui");
        assert_eq!(member_owning_path("packages/ui/src/a.ts", &ws), Some("@acme/ui"));
        assert_eq!(member_owning_path("/repo/packages/ui/src/a.ts", &ws), Some("@acme/ui"));
        assert_eq!(member_owning_path("packages/ui-kit/src/a.ts", &ws), None);
        assert_eq!(member_owning_path("src/main.ts", &ws), None);
    }

    #[test]
    fn workspace_none_falls_back_to_generic_install_hint() {
        // No workspace info supplied → existing behaviour.
        let log = r#"Could not resolve "@plane/propel/tooltip" from "src/avatar.tsx""#;
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        let suggestion = err.suggestion.unwrap();
        // Names the package, not the subpath: `@plane/propel/tooltip` is not
        // installable and 404s whether or not a workspace was detected.
        assert!(
            suggestion.contains("install `@plane/propel` with the repo's own package manager"),
            "got {suggestion}"
        );
        assert!(!suggestion.contains("install `@plane/propel/tooltip`"), "got {suggestion}");
    }

    #[test]
    fn build_command_example_matches_package_manager() {
        use super::super::bundler::PackageManager;
        assert!(build_command_example(PackageManager::Pnpm, "foo").starts_with("pnpm "));
        assert!(build_command_example(PackageManager::Pnpm, "foo").contains("--filter foo"));
        assert!(build_command_example(PackageManager::Npm, "foo").contains("--workspace foo"));
        assert!(build_command_example(PackageManager::Yarn, "foo").contains("workspaces foreach"));
        assert!(build_command_example(PackageManager::Bun, "foo").contains("--filter foo"));
    }

    // ---- missing_exports -------------------------------------------------

    fn alias(name: &str, index: usize) -> crate::importer::bundler::BundleAlias {
        crate::importer::bundler::BundleAlias {
            name: name.into(),
            target: crate::importer::bundler::AliasTarget::Source("export {};".into()),
            index,
        }
    }

    #[test]
    fn classifies_an_invalid_define_value() {
        // esbuild names the value but not the rule, and the value can come
        // from the manifest's `defines:` or from a `define` injected by user
        // plugin code in `pluginsSource`, which nothing can validate ahead of
        // time. A real import burned four build attempts on this exact line.
        let log = "error during build:\n[vite:define] Transform failed with 1 error:\nerror: Invalid define value (must be an entity name or JS literal): 1.0.0\n";
        let err = classify(log, None, &BTreeSet::new()).expect("should classify");
        assert!(err.title.contains("1.0.0"), "{}", err.title);
        let s = err.suggestion.expect("needs a suggestion");
        // Must show the fix...
        assert!(s.contains("\"1.0.0\""), "{s}");
        // ...and name both places a define can come from, since the manifest
        // check cannot see the plugin-injected one.
        assert!(s.contains("pluginsSource"), "{s}");
    }

    #[test]
    fn missing_exports_groups_by_exporter() {
        // Rollup aborts on the first of these, so before the markers existed
        // each of the three cost its own multi-minute build.
        let log = "\
SC_MISSING_EXPORT\t/s/statecraft.alias.imports.0.ts\tonServerPrefetch
SC_MISSING_EXPORT\t/s/statecraft.alias.imports.0.ts\tdefineComponent
SC_MISSING_EXPORT\t/repo/other.ts\tsomethingElse
";
        let err = missing_exports(log, &[alias("#imports", 0)], Path::new("/s")).expect("classified");
        assert!(err.title.starts_with("3 names"), "{}", err.title);
        assert!(err.detail.contains("onServerPrefetch, defineComponent"), "{}", err.detail);
        assert!(err.detail.contains("/repo/other.ts"), "{}", err.detail);
    }

    #[test]
    fn missing_exports_maps_scratch_file_back_to_alias_name() {
        // `statecraft.alias.imports.0.ts` means nothing to the author; the
        // alias they wrote does.
        let log = "SC_MISSING_EXPORT\t/s/statecraft.alias.imports.0.ts\tdefineComponent\n";
        let err = missing_exports(log, &[alias("#imports", 0)], Path::new("/s")).expect("classified");
        assert!(err.detail.contains("`#imports`"), "{}", err.detail);
        assert!(!err.detail.contains("statecraft.alias"), "{}", err.detail);
    }

    #[test]
    fn missing_exports_is_marker_driven_not_text_driven() {
        // Rollup has two wordings for this condition, so matching prose would
        // silently miss half the cases. No marker => fall through to classify.
        let log = "error during build:\n\"X\" is not exported by \"y\", imported by \"z\".\n";
        assert!(missing_exports(log, &[], Path::new("/s")).is_none());
    }

    #[test]
    fn missing_exports_survives_ansi_and_dedupes() {
        let log = "\u{1b}[31mSC_MISSING_EXPORT\t/a.ts\tfoo\u{1b}[0m\nSC_MISSING_EXPORT\t/a.ts\tfoo\n";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        assert!(err.title.starts_with("1 name "), "{}", err.title);
    }

    /// Issue #260: `default` is decisive on its own. The old suggestion sent
    /// the author of this exact log looking at `#imports` twice.
    #[test]
    fn a_missing_default_names_the_frame_contract_not_the_alias_shim() {
        let log = "SC_MISSING_EXPORT\t/s/import-frame-install.ts\tdefault\n";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        // The exporter is named as the key the author wrote, not our filename.
        assert!(err.detail.contains("`build.frameInstallSource`"), "{}", err.detail);
        let s = err.suggestion.unwrap();
        assert!(s.contains("DEFAULT-export"), "{s}");
        assert!(s.contains("export default (app)"), "{s}");
        // ...and the shim advice, which is for a different cause, is gone.
        assert!(!s.contains("#imports"), "{s}");
        assert!(!s.contains("aliases[].source"), "{s}");
    }

    /// The path forms (`frame:` / `frameInstall:`) point at a repo file we
    /// cannot recognise by name. `default` is missing from it, and only three
    /// barrel lines ever ask for a default, so the advice still lands.
    #[test]
    fn a_missing_default_from_a_repo_module_still_gets_the_frame_contract_advice() {
        let log = "SC_MISSING_EXPORT\t/repo/src/plugins/index.ts\tdefault\n";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        let s = err.suggestion.unwrap();
        assert!(s.contains("DEFAULT-export"), "{s}");
        assert!(s.contains("frameInstall"), "{s}");
    }

    /// Issue #261: rollup already knew, one line earlier in the same log.
    #[test]
    fn a_matching_namespace_conflict_wins_over_every_other_arm() {
        let log = "\
SC_NAMESPACE_CONFLICT\t/s/import-entry.ts\tuseModal\tnaive-ui/es/index.mjs | src/components/Modal/index.ts
SC_MISSING_EXPORT\t/s/import-entry.ts\tuseModal
";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        let s = err.suggestion.unwrap();
        assert!(s.contains("AMBIGUOUS STAR RE-EXPORT"), "{s}");
        // Both source modules: the actionable fact the old message lost.
        assert!(s.contains("naive-ui/es/index.mjs"), "{s}");
        assert!(s.contains("src/components/Modal/index.ts"), "{s}");
        // And it comes first, ahead of anything else.
        let conflict_at = s.find("AMBIGUOUS STAR RE-EXPORT").unwrap();
        assert!(
            s.find("aliases[].source").map(|i| i > conflict_at).unwrap_or(true),
            "{s}"
        );
    }

    /// A conflict about a different binding must not be attached to this
    /// missing export. That would repeat the right-advice-wrong-cause problem
    /// the issue is about, one level down.
    #[test]
    fn an_unrelated_namespace_conflict_is_not_reported_as_the_cause() {
        let log = "\
SC_NAMESPACE_CONFLICT\t/s/import-entry.ts\tuseDialog\ta.mjs | b.ts
SC_MISSING_EXPORT\t/s/import-entry.ts\tuseModal
";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        let s = err.suggestion.unwrap();
        assert!(!s.contains("AMBIGUOUS STAR RE-EXPORT"), "{s}");
    }

    /// Regression: the shim text still prints for the cause it was written
    /// for, and only then.
    #[test]
    fn the_alias_shim_text_still_prints_for_an_alias_shim() {
        let log = "SC_MISSING_EXPORT\t/s/statecraft.alias.imports.0.ts\tdefineComponent\n";
        let err = missing_exports(log, &[alias("#imports", 0)], Path::new("/s")).expect("classified");
        let s = err.suggestion.unwrap();
        assert!(s.contains("aliases[].source"), "{s}");
        assert!(s.contains("#imports"), "{s}");
    }

    /// A scratch filename is only one of ours when it is actually in the
    /// scratch dir. A repo that owns an `import-entry.ts` must not be told it
    /// wrote an `entrySource`.
    #[test]
    fn a_same_named_repo_file_is_not_claimed_as_a_synthesised_module() {
        let log = "SC_MISSING_EXPORT\t/repo/src/import-entry.ts\tuseModal\n";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        assert!(err.detail.contains("/repo/src/import-entry.ts"), "{}", err.detail);
        assert!(!err.detail.contains("entrySource"), "{}", err.detail);
    }

    /// The green-build half of #261: nothing failed, so nothing else in the
    /// pipeline will ever mention the name that vanished.
    #[test]
    fn a_conflict_on_a_green_build_becomes_a_warning() {
        let log = "SC_NAMESPACE_CONFLICT\t/s/import-entry.ts\tuseModal\tnaive-ui | src/components/Modal\n";
        let w = namespace_conflict_warning(log).expect("warned");
        assert_eq!(w.code, "ambiguous_star_reexport");
        assert!(w.message.contains("useModal"), "{}", w.message);
        assert!(w.message.contains("naive-ui"), "{}", w.message);
        assert!(namespace_conflict_warning("no markers here").is_none());
    }

    #[test]
    fn namespace_conflicts_dedupe_and_survive_ansi() {
        let log = "\u{1b}[33mSC_NAMESPACE_CONFLICT\t/s/e.ts\tuseModal\ta | b\u{1b}[0m\nSC_NAMESPACE_CONFLICT\t/s/e.ts\tuseModal\ta | b\n";
        assert_eq!(namespace_conflicts(&strip_ansi(log)).len(), 1);
    }

    #[test]
    fn missing_exports_notes_truncation() {
        let log = "SC_MISSING_EXPORT\t/a.ts\tfoo\nSC_MISSING_EXPORT_TRUNCATED\n";
        let err = missing_exports(log, &[], Path::new("/s")).expect("classified");
        assert!(err.detail.contains("more were reported"), "{}", err.detail);
    }

    // --- issue #263 ------------------------------------------------------

    fn extra(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn package_name_of_handles_subpaths_and_scopes() {
        assert_eq!(package_name_of("defu"), "defu");
        assert_eq!(package_name_of("defu/dist/index.mjs"), "defu");
        assert_eq!(package_name_of("@tanstack/vue-table"), "@tanstack/vue-table");
        assert_eq!(package_name_of("@tanstack/vue-table/build/x"), "@tanstack/vue-table");
        // A lone scope is not a package; don't slice past the end.
        assert_eq!(package_name_of("@tanstack"), "@tanstack");
    }

    /// The half of rollup's line that says where resolution was attempted
    /// from. Dropping it made the pre-#263 message useless.
    #[test]
    fn unresolved_extraction_pairs_a_specifier_with_its_importer() {
        let log = "=== stderr ===\n[vite]: Rollup failed to resolve import \"defu\" from \"/repo/.nuxt/app.config.mjs\".\n";
        assert_eq!(
            extract_unresolved_import(log),
            Some(("defu", Some("/repo/.nuxt/app.config.mjs"))),
        );
        let older = "Could not resolve \"defu\" from \"/repo/src/a.vue\"";
        assert_eq!(extract_unresolved_import(older), Some(("defu", Some("/repo/src/a.vue"))));
    }

    /// Two failures in one log must not glue the first specifier to the
    /// second importer, which is why the scan is per-line.
    #[test]
    fn unresolved_extraction_does_not_cross_lines() {
        let log = "Could not resolve \"alpha\"\nCould not resolve \"beta\" from \"/repo/b.vue\"\n";
        assert_eq!(extract_unresolved_import(log), Some(("alpha", None)));
    }

    #[test]
    fn an_unresolved_import_names_the_file_that_asked_for_it() {
        let log = "[vite]: Rollup failed to resolve import \"defu\" from \"/repo/.nuxt/app.config.mjs\".";
        let err = classify(log, None, &BTreeSet::new()).expect("classified");
        assert!(err.detail.contains("/repo/.nuxt/app.config.mjs"), "got {}", err.detail);
        // And it must offer the key that actually fixes the transitive case.
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("build.extraPackages"), "got {suggestion}");
        assert!(suggestion.contains("TRANSITIVELY"), "got {suggestion}");
    }

    /// Once the package is declared, every other remediation is wrong: it is
    /// installed, the fallback offered it, and it still didn't resolve.
    #[test]
    fn a_declared_extra_package_gets_a_different_message_entirely() {
        let log = "[vite]: Rollup failed to resolve import \"defu\" from \"/repo/.nuxt/app.config.mjs\".";
        let err = classify(log, None, &extra(&["defu"])).expect("classified");
        assert!(err.title.contains("IS in `extraPackages`"), "got {}", err.title);
        assert!(err.detail.contains("/repo/.nuxt/app.config.mjs"), "got {}", err.detail);
        let suggestion = err.suggestion.unwrap();
        // Neither "install it" nor "declare it": both are already done.
        assert!(!suggestion.contains("npm install"), "got {suggestion}");
        assert!(suggestion.contains("externals"), "got {suggestion}");
        // A Rust string literal wrapped across lines needs a trailing `\`, and
        // without one the source indentation lands in the message. This arm
        // caught exactly that while it was being written.
        assert!(!err.detail.contains("  "), "collapsed continuation: {}", err.detail);
        assert!(!suggestion.contains("  "), "collapsed continuation: {suggestion}");
    }

    /// A subpath import of a declared package is a distinct cause: the range
    /// installed a version that doesn't ship that path. The message has to
    /// name the subpath rather than the package.
    #[test]
    fn a_declared_extra_package_subpath_says_it_is_a_subpath() {
        let log = "[vite]: Rollup failed to resolve import \"@nuxt/ui/vite\" from \"/repo/x.ts\".";
        let err = classify(log, None, &extra(&["@nuxt/ui"])).expect("classified");
        assert!(err.detail.contains("subpath"), "got {}", err.detail);
        assert!(err.detail.contains("/vite"), "got {}", err.detail);
        assert!(!err.detail.contains("  "), "collapsed continuation: {}", err.detail);
    }

    /// The alias arm must still win for an alias-shaped specifier. A name that
    /// happens to be listed should not stop `#imports` from suggesting
    /// `aliases:`.
    #[test]
    fn an_alias_shaped_specifier_is_still_an_alias() {
        let log = "[vite]: Rollup failed to resolve import \"#imports\" from \"/repo/a.vue\".";
        let err = classify(log, None, &extra(&["defu"])).expect("classified");
        assert!(err.title.contains("looks like a Vite alias"), "got {}", err.title);
    }
}
