use super::*;

#[cfg(test)]
mod external_default_import_tests {
    use super::*;

    #[test]
    fn the_shape_we_actually_emit_fires() {
        // Vite lib mode mangles identifiers but not whitespace, so this is
        // what a real bundle's header looks like. The naive-ui-admin bundle
        // opened exactly this way before #262 was fixed.
        let js = br#"import { jsxs as f } from "react/jsx-runtime";
import require$$0, { ref as r } from "vue";
const x = 1;"#;
        assert_eq!(external_default_imports(js), vec!["vue"]);
    }

    #[test]
    fn the_minified_shape_fires() {
        // We do not currently minify whitespace, but we are one Vite config
        // change away from it, and the check must not depend on that.
        let js = br#"import a,{b as c}from"vue";const x=1;"#;
        assert_eq!(external_default_imports(js), vec!["vue"]);
    }

    #[test]
    fn a_default_beside_a_namespace_fires() {
        let js = br#"import a, * as ns from "vue";"#;
        assert_eq!(external_default_imports(js), vec!["vue"]);
    }

    #[test]
    fn single_quotes_and_a_missing_semicolon_fire() {
        let js = b"import Vue from 'vue'\nexport default Vue";
        assert_eq!(external_default_imports(js), vec!["vue"]);
    }

    #[test]
    fn a_multi_line_clause_fires() {
        let js = br#"import Vue, {
  ref,
  computed
} from "vue";"#;
        assert_eq!(external_default_imports(js), vec!["vue"]);
    }

    #[test]
    fn the_shim_and_the_react_peers_fire() {
        // #262 is not a Vue bug, only a Vue sighting: eleven React peers and
        // our own next/navigation shim have named exports only too.
        let js = br#"import n from "next/navigation";
import cva from "class-variance-authority";
import { Link } from "react-router-dom";"#;
        assert_eq!(
            external_default_imports(js),
            vec!["next/navigation", "class-variance-authority"]
        );
    }

    #[test]
    fn a_default_import_below_the_hoisted_helpers_fires() {
        // Rollup emits helpers above the imports in some shapes, so the check
        // cannot assume byte 0.
        let js = br#"var g=(e,t)=>e;
import R from "@vue/runtime-core";"#;
        assert_eq!(external_default_imports(js), vec!["@vue/runtime-core"]);
    }

    #[test]
    fn a_namespace_import_is_silent() {
        // This is what the fix emits, so a hit here would mean the warning
        // fires identically before and after, the exact failure #256 warns
        // about.
        let js = br#"import * as vue from "vue";
import { ref } from "vue";"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn named_side_effect_and_dynamic_imports_are_silent() {
        let js = br#"import { ref, computed } from "vue";
import "vue";
import"vue";
const p = import("vue");"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn re_exports_are_silent() {
        // `export * from "vue"` is how the pin itself is built. It binds no
        // default and must not be reported.
        let js = br#"export * from "vue";
export { ref } from "vue";"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn a_specifier_that_merely_contains_a_known_one_is_silent() {
        let js = br#"import x from "vue-router";
import y from "my-vue";
import z from "@vue/runtime-core-extra";"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn an_at_import_object_key_is_silent() {
        // Real shape, from demo-google-keep-jss and demo-vercel-stitches,
        // both of which carry it inside the scan window.
        let js = br#"const fn = { "@charset": !0, "@import": !0 };"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn the_word_import_in_prose_is_silent() {
        // Verbatim from the demo-vuetify bundle: we do not strip comments, so
        // English text containing "import" reaches the scanner.
        let js = br#"// Users can import and modify the exported hotkeyMap as needed
const keyMap = { type: Object };"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn an_external_that_does_have_a_default_is_silent() {
        // The contrast case, and a guard against anyone "helpfully" adding
        // react to EXTERNALS_WITHOUT_DEFAULT_EXPORT: these pins carry an
        // explicit `export { default }` and these imports work today.
        let js = br#"import React from "react";
import clsx from "clsx";
import styled from "styled-components";"#;
        assert!(external_default_imports(js).is_empty());
    }

    #[test]
    fn only_the_import_header_is_scanned() {
        // Pins the 64 KiB window as a deliberate contract rather than an
        // accident, so shrinking it is a test failure and not a silent
        // behaviour change.
        let mut js = vec![b' '; 70_000];
        js.extend_from_slice(br#"import Vue from "vue";"#);
        assert!(external_default_imports(&js).is_empty());
    }

    #[test]
    fn the_warning_names_every_specifier_once() {
        let js = br#"import Vue from "vue";
import S from "@vue/shared";
import V2 from "vue";"#;
        let w = scan_external_default_imports(js, &[]).expect("fires");
        assert_eq!(w.code, "external_default_import");
        assert_eq!(w.message.matches("`vue`").count(), 1, "{}", w.message);
        assert!(w.message.contains("`@vue/shared`"), "{}", w.message);
        // The browser's own error text, verbatim: it is the string a user
        // will paste into a search box.
        assert!(
            w.message.contains("does not provide an export named 'default'"),
            "{}",
            w.message
        );
    }

    #[test]
    fn a_clean_bundle_produces_no_warning() {
        let js = br#"import * as vue$1 from "vue";
import { ref } from "vue";"#;
        assert!(scan_external_default_imports(js, &[]).is_none());
    }
}

#[cfg(test)]
mod css_warning_tests {
    use super::*;

    /// The `vikunja` shape. Its `<XButton>` rendered invisible: the rules were
    /// all there and every colour in them came from a `var()` nothing
    /// declared.
    #[test]
    fn undefined_custom_properties_fire_on_the_vikunja_shape() {
        let css = ".button{display:inline-flex;background-color:var(--primary);\
                   box-shadow:var(--shadow-sm);color:var(--button-text-color)}\
                   .is-danger{background-color:var(--danger)}\
                   :root{--button-white-space:nowrap}";
        let w = scan_undefined_custom_properties(css.as_bytes()).expect("fires");
        assert_eq!(w.code, "css_undefined_custom_properties");
        assert!(w.message.contains("--primary"), "{}", w.message);
    }

    /// The residue a runtime theme provider leaves is not a defect. PrimeVue's
    /// Aura preset writes `--p-*` from `installFrame`, and radix writes
    /// `--radix-*` during layout, measured at 5–7% of the referenced surface
    /// on the fixed builds of five real repos. Warning on that residue
    /// would make the signal worthless.
    #[test]
    fn a_small_runtime_injected_residue_does_not_fire() {
        let mut css = String::from(":root{");
        for i in 0..40 {
            css.push_str(&format!("--tok-{i}:#fff;"));
        }
        css.push('}');
        for i in 0..40 {
            css.push_str(&format!(".c{i}{{color:var(--tok-{i})}}"));
        }
        // Two undefined out of 42 referenced ≈ 5%.
        css.push_str(".x{height:var(--radix-accordion-content-height)}");
        css.push_str(".y{color:var(--p-primary-color)}");
        assert!(scan_undefined_custom_properties(css.as_bytes()).is_none());
    }

    /// `var(--x, 1rem)` is a deliberate optional hook: the fallback is the
    /// value when nothing declares it, so it cannot render anything invisible.
    #[test]
    fn a_fallback_makes_an_undeclared_property_fine() {
        let css = ".a{gap:var(--gap, 1rem)}.b{gap:var(--pad, 0)}.c{gap:var(--m, 2px)}";
        assert!(scan_undefined_custom_properties(css.as_bytes()).is_none());
    }

    /// `var(--x)` must not be mistaken for a declaration of `--x`, or nothing
    /// would ever be undefined.
    #[test]
    fn a_reference_is_not_a_declaration() {
        let declared = collect_declared_custom_properties(".a{color:var(--only-referenced)}");
        assert!(declared.is_empty(), "{declared:?}");
        let declared = collect_declared_custom_properties(":root{--real: 1px}");
        assert!(declared.contains("--real"), "{declared:?}");
    }

    /// The `elk` shape: five components styled entirely in utilities, against
    /// 170 bytes of CSS.
    #[test]
    fn class_coverage_fires_when_the_stylesheet_is_all_but_absent() {
        let js = r#"const V={class:"common-checkbox flex items-center cursor-pointer"};
                    const W={class:"common-radio w-full gap-y-1 text-sm py-1"};
                    const X={class:"justify-between border rounded px-4 py-2 text-secondary"};"#;
        let css = ".common-checkbox{display:block}";
        let w = scan_class_coverage(js.as_bytes(), css.as_bytes()).expect("fires");
        assert_eq!(w.code, "css_class_coverage");
        assert!(w.message.contains("items-center"), "{}", w.message);
    }

    /// The single most important guard here, and the one only real bundles
    /// revealed. sakai-vue's fixed build (1.1 MB of CSS, every Tailwind
    /// utility emitted, components rendering correctly) scores 0% class
    /// coverage, because PrimeVue applies `p-icon` and friends and defines
    /// them from its runtime theme. A percentage alone calls the best bundle
    /// in the set the worst one.
    #[test]
    fn a_large_stylesheet_is_never_reported_however_low_its_coverage() {
        let mut js = String::new();
        for i in 0..20 {
            js.push_str(&format!("{{class:\"p-runtime-{i}\"}},"));
        }
        // A big, busy stylesheet that happens to define none of them.
        let mut css = String::new();
        while css.len() <= CLASS_COVERAGE_MAX_CSS_BYTES {
            css.push_str(".something-else{color:red}");
        }
        assert!(scan_class_coverage(js.as_bytes(), css.as_bytes()).is_none());
        // Truncate the same stylesheet below the size gate and it reports.
        let small = ".something-else{color:red}";
        let w = scan_class_coverage(js.as_bytes(), small.as_bytes()).expect("fires when tiny");
        assert!(w.message.contains("bytes of CSS"), "{}", w.message);
    }

    /// A design system whose stylesheet does define its classes must stay
    /// silent, or the warning is noise on every healthy build.
    #[test]
    fn class_coverage_is_silent_when_the_classes_are_defined() {
        let mut js = String::new();
        let mut css = String::new();
        for i in 0..20 {
            js.push_str(&format!("{{class:\"tok-{i} shared\"}},"));
            css.push_str(&format!(".tok-{i}{{color:red}}"));
        }
        css.push_str(".shared{display:block}");
        assert!(scan_class_coverage(js.as_bytes(), css.as_bytes()).is_none());
    }

    /// Too few tokens to measure. A design system that applies three classes
    /// is as likely to be correct as broken, and a ratio over three samples
    /// says nothing.
    #[test]
    fn class_coverage_needs_enough_tokens_to_mean_anything() {
        let js = r#"{class:"a b c"}"#;
        assert!(scan_class_coverage(js.as_bytes(), "".as_bytes()).is_none());
    }

    /// Prefix matching would call `.flex` covered because the sheet has
    /// `.flex-col`, which is the exact way a coverage check quietly stops
    /// working.
    #[test]
    fn a_class_selector_match_respects_token_boundaries() {
        assert!(!css_defines_class(".flex-col{flex-direction:column}", "flex"));
        assert!(css_defines_class(".flex{display:flex}", "flex"));
        assert!(css_defines_class(".flex-col{flex-direction:column}", "flex-col"));
        // Tailwind escapes `:` and `/` in the selector; the token in the JS
        // does not carry the backslash.
        assert!(css_defines_class(r".md\:flex{display:flex}", "md:flex"));
        assert!(css_defines_class(r".w-1\/2{width:50%}", "w-1/2"));
    }

    /// PrimeVue's compiled components read `class: t.cx("root")`, where the
    /// string is an argument to a runtime lookup and `root` is a style key
    /// rather than a class name. Reading it harvested 115 phantom class names
    /// from sakai-vue and reported them missing from its fixed build as well
    /// as its broken one.
    #[test]
    fn a_computed_class_value_is_not_harvested() {
        let toks = collect_applied_class_tokens(r#"{class: t.cx("root")},{class: j(t.cx("icon"))}"#);
        assert!(toks.is_empty(), "{toks:?}");
        // A regex or an object in the value position, likewise.
        let toks = collect_applied_class_tokens(r#"{class: { pattern: /^\.([a-z]*)$/ }}"#);
        assert!(toks.is_empty(), "{toks:?}");
        // But Vue's `normalizeClass` wrapper around a real list is a literal.
        let toks = collect_applied_class_tokens(r#"{class: u(["a-real-class flex"])}"#);
        assert!(toks.contains("a-real-class"), "{toks:?}");
        assert!(toks.contains("flex"), "{toks:?}");
    }

    /// A real class list is longer than the window used to decide whether the
    /// value is a literal at all. elk's checkbox carries 78 characters, and
    /// conflating the two spans found the opening quote, missed the closing
    /// one, and skipped the binding, harvesting 0 tokens from a bundle whose
    /// components are nothing but utility classes.
    #[test]
    fn a_long_class_list_is_read_whole() {
        let js = r#"{class: ["common-checkbox flex items-center cursor-pointer py-1 text-md w-full gap-y-1"]}"#;
        let toks = collect_applied_class_tokens(js);
        assert!(toks.contains("common-checkbox"), "{toks:?}");
        // The last token is 86 characters into the string, past any window
        // that could plausibly be used for the literal-or-not decision.
        assert!(toks.contains("gap-y-1"), "{toks:?}");
        assert_eq!(toks.len(), 8, "{toks:?}");
    }

    /// The ratio's denominator is every property the stylesheet reads, not
    /// only the ones read without a fallback. Dividing by the latter put
    /// baserow's healthy build at 54%, because the denominator was doing all
    /// the work, and the check would have fired on a bundle that was fine.
    #[test]
    fn the_ratio_denominator_is_the_whole_referenced_surface() {
        // 20 properties declared and read with a fallback, plus two read
        // without one and undeclared: 2/22 ≈ 9%, not 2/2 = 100%.
        let mut css = String::from(":root{");
        for i in 0..20 {
            css.push_str(&format!("--ok-{i}:1px;"));
        }
        css.push('}');
        for i in 0..20 {
            css.push_str(&format!(".a{i}{{margin:var(--ok-{i}, 0)}}"));
        }
        css.push_str(".x{color:var(--gone)}.y{color:var(--also-gone)}");
        assert!(
            scan_undefined_custom_properties(css.as_bytes()).is_none(),
            "two undefined out of a 22-property surface is not a finding"
        );
    }

    /// `classList` and `myclass` are not class bindings; reading their
    /// neighbours as class names would poison the ratio.
    #[test]
    fn only_whole_word_class_keys_are_harvested() {
        let toks = collect_applied_class_tokens(r#"el.classList="not-a-binding";x.myclass="nope";"#);
        assert!(toks.is_empty(), "{toks:?}");
        let toks = collect_applied_class_tokens(r#"{class:"real-one"}"#);
        assert!(toks.contains("real-one"), "{toks:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_exports_are_read_from_the_build_drivers_record() {
        let scratch = tempfile::tempdir().unwrap();
        assert!(read_package_exports(scratch.path()).is_empty(), "no record");
        std::fs::write(
            scratch.path().join("package-exports.json"),
            r#"{"Input":"@usememos/ui","Button":"@usememos/ui","":"x"}"#,
        )
        .unwrap();
        assert_eq!(
            read_package_exports(scratch.path()),
            vec![
                PackageExport { name: "Button".into(), package: "@usememos/ui".into() },
                PackageExport { name: "Input".into(), package: "@usememos/ui".into() },
            ]
        );
        std::fs::write(scratch.path().join("package-exports.json"), "not json").unwrap();
        assert!(read_package_exports(scratch.path()).is_empty(), "an unreadable record");
    }

    #[test]
    fn node_modules_from_a_failed_pnpm_install_is_not_installed() {
        let dir = tempfile::tempdir().unwrap();
        let nm = dir.path().join("node_modules");
        // pnpm creates `.pnpm/` first; a failed install leaves only that.
        fs::create_dir_all(nm.join(".pnpm").join("react@19.0.0")).unwrap();
        assert!(!has_node_modules(dir.path()));
        // A finished pnpm install has `.modules.yaml`.
        fs::write(nm.join(".modules.yaml"), "layoutVersion: 5\n").unwrap();
        assert!(has_node_modules(dir.path()));
        // A finished npm install has `.package-lock.json`.
        let npm = tempfile::tempdir().unwrap();
        fs::create_dir_all(npm.path().join("node_modules")).unwrap();
        assert!(!has_node_modules(npm.path()));
        fs::write(npm.path().join("node_modules").join(".package-lock.json"), "{}").unwrap();
        assert!(has_node_modules(npm.path()));
    }

    // Pin readers + version-match logic moved to `crate::node_manager`;
    // see `daemon/core/src/node_manager.rs` for the parallel tests.

    #[test]
    fn unprocessed_tailwind_directive_detection() {
        // The dub failure shape: minified output where the v3 directives
        // passed through verbatim, followed by inlined token CSS.
        let dub_unstyled = b"@tailwind base;@tailwind components;@tailwind utilities;:root,.light{--bg-default: 255 255 255}";
        assert!(css_has_unprocessed_tailwind_directive(
            dub_unstyled,
            TailwindMode::V3
        ));

        // A processed build expands the directives away: preflight +
        // utilities, no literal `@tailwind` keyword anywhere.
        let processed = b"*,::before,::after{box-sizing:border-box}.flex{display:flex}";
        assert!(!css_has_unprocessed_tailwind_directive(
            processed,
            TailwindMode::V3
        ));

        // v4: the injected `@import "tailwindcss"` surviving (incl. minified).
        assert!(css_has_unprocessed_tailwind_directive(
            b"@import \"tailwindcss\";:root{--x:1}",
            TailwindMode::V4
        ));
        assert!(css_has_unprocessed_tailwind_directive(
            b"@import\"tailwindcss\";:root{--x:1}",
            TailwindMode::V4
        ));
        // A v4 build that imported some *other* stylesheet must not trip.
        assert!(!css_has_unprocessed_tailwind_directive(
            b"@import \"./fonts.css\";.flex{display:flex}",
            TailwindMode::V4
        ));
    }

    #[test]
    fn tailwind_preflight_detection_gates_duplicate_directives() {
        // Preflight present → Tailwind ran.
        assert!(css_has_tailwind_preflight(
            b"*,::before,::after{box-sizing:border-box}.flex{display:flex}"
        ));
        assert!(css_has_tailwind_preflight(
            b"*,::after,::before{box-sizing: border-box}"
        ));
        // The dub-unstyled output has no preflight.
        assert!(!css_has_tailwind_preflight(
            b"@tailwind base;@tailwind utilities;:root,.light{--bg-default: 255 255 255}"
        ));

        // The real working-dub shape: a leftover duplicate `@tailwind`
        // directive (from the inlined globals) sits alongside the
        // expanded preflight + utilities. The guard pairs the two
        // helpers, so this must read as a success: directive present but
        // preflight also present.
        let working_dub = b"@tailwind base;@tailwind components;@tailwind utilities;*,::before,::after{box-sizing:border-box}.bg-default{background:#fff}";
        assert!(css_has_unprocessed_tailwind_directive(working_dub, TailwindMode::V3));
        assert!(css_has_tailwind_preflight(working_dub));
        // The guard's effective condition is `directive && !preflight`:
        let trips = css_has_unprocessed_tailwind_directive(working_dub, TailwindMode::V3)
            && !css_has_tailwind_preflight(working_dub);
        assert!(!trips, "a build with preflight must not trip the guard");
    }

    #[test]
    fn a_rename_source_is_consumed_by_position_not_recognised() {
        // `-z` emits the source of a rename as its own prefix-less record. The
        // first version rejected it by testing byte 2 for a space, which a
        // path like `ab cd/x.js` satisfies — so the warning named `cd/x.js`, a
        // file that does not exist.
        let out = "R  new/x.js\0ab cd/x.js\0 M src/app.ts\0?? .yarnrc.yml\0";
        let paths: Vec<String> = parse_git_status_z(out).into_iter().collect();
        assert_eq!(paths, vec![".yarnrc.yml", "new/x.js", "src/app.ts"]);

        // An ordinary entry whose path merely contains spaces is still an
        // entry; only a record following an R/C is a source.
        let spaced = "?? a b/c d.txt\0";
        let paths: Vec<String> = parse_git_status_z(spaced).into_iter().collect();
        assert_eq!(paths, vec!["a b/c d.txt"]);

        // `node_modules` is what an install is supposed to write.
        let nm = "?? node_modules/\0?? node_modules/foo/index.js\0 M src/a.ts\0";
        let paths: Vec<String> = parse_git_status_z(nm).into_iter().collect();
        assert_eq!(paths, vec!["src/a.ts"]);
    }

    #[test]
    fn parse_yarn_major_reads_the_binary_version() {
        // #179 A2: ask the binary rather than the lockfile. Classic vs Berry.
        assert_eq!(parse_yarn_major("1.22.19\n"), Some(1));
        assert_eq!(parse_yarn_major("3.6.4"), Some(3));
        assert_eq!(parse_yarn_major("4.12.0\n"), Some(4));
        // Tolerate a leading blank line / surrounding whitespace.
        assert_eq!(parse_yarn_major("\n  2.4.3  \n"), Some(2));
        // Unparseable output → None (caller adds no Classic-only flags).
        assert_eq!(parse_yarn_major(""), None);
        assert_eq!(parse_yarn_major("yarn: command not found"), None);
    }

    #[tokio::test]
    async fn a_pinned_yarn_version_answers_the_probe_without_asking_corepack() {
        // Issue #294's second half. The install runs `corepack yarn@1.22.22`,
        // but the probe used to run a bare `corepack yarn`, which resolves
        // through the Last Known Good file — Berry on the machine that found
        // this. Reporting 3 for an install about to run 1 drops
        // `--ignore-optional` and `--pure-lockfile` and hands
        // `--mode=skip-build` to a binary that rejects it.
        //
        // A directory with no yarn in it: if this ever spawned anything, the
        // answer would be `None`, not `Some(1)`.
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(
            yarn_major_version(tmp.path(), true, Some("1.22.22")).await,
            Some(1),
        );
        assert_eq!(
            yarn_major_version(tmp.path(), true, Some("4.12.0")).await,
            Some(4),
        );
    }

    /// Issue #249. Real stderr from the Twenty CRM folder import: the repo pins
    /// Yarn Berry via `yarnPath`, and the release binary wasn't in the tree.
    #[test]
    fn classify_install_error_recognises_a_failed_native_build() {
        // Real `@vueform/multiselect` output. npm reports a numeric code for a
        // failed lifecycle script, and its first eight lines are deprecation
        // warnings, which bury the actual cause deep in the message.
        let stderr = "npm warn deprecated inflight@1.0.6: This module is not supported\n\
                      npm warn deprecated stable@0.1.8: Modern JS already guarantees\n\
                      npm warn deprecated urix@0.1.0: Please see the deprecation notice\n\
                      npm warn deprecated node-sass@7.0.3: Node Sass is no longer supported\n\
                      npm warn deprecated core-js@2.6.12: no longer maintained\n\
                      npm warn deprecated rimraf@3.0.2: versions prior to v4 unsupported\n\
                      npm warn deprecated glob@10.5.0: old versions are not supported\n\
                      npm warn deprecated request@2.88.2: request has been deprecated\n\
                      npm error code 1\n\
                      npm error path /repo/node_modules/node-sass\n\
                      npm error command failed\n\
                      npm error gyp ERR! configure error\n\
                      npm error ModuleNotFoundError: No module named 'distutils'\n";
        let err = classify_install_error("npm", Some(1), stderr, "Dependency install failed");
        assert!(err.title.contains("install script"), "got {}", err.title);
        // The excerpt must reach the actual failure, not stop at the warnings.
        assert!(err.detail.contains("npm error code 1"), "got {}", err.detail);
        assert!(!err.detail.contains("inflight"), "got {}", err.detail);
        let s = err.suggestion.unwrap_or_default();
        assert!(s.contains("--ignore-scripts"), "got {s}");
        assert!(s.contains("installCommand"), "got {s}");
    }

    #[test]
    fn classify_install_error_recognises_missing_yarn_release() {
        let err = classify_install_error(
            "yarn",
            Some(1),
            "Internal Error: ENOENT: no such file or directory, stat \
             '/private/var/folders/x/dsimport-abc/packages/.yarn/releases/yarn-4.13.0.cjs'\n",
            "Dependency install failed",
        );
        assert!(err.title.contains("Yarn"), "got {}", err.title);
        let s = err.suggestion.unwrap_or_default();
        assert!(s.contains("yarnPath"), "got {s}");
        // It must not send the reader to another package manager.
        assert!(!s.contains("install.packageManager: pnpm"), "got {s}");
    }

    /// The wall an agent hits right after being told "try npm".
    #[test]
    fn classify_install_error_recognises_npm_on_workspace_protocol() {
        let err = classify_install_error(
            "npm",
            Some(1),
            "npm error code EUNSUPPORTEDPROTOCOL\n\
             npm error Unsupported URL Type \"workspace:\": workspace:*\n",
            "Dependency install failed",
        );
        assert!(err.title.contains("workspace:"), "got {}", err.title);
    }

    /// The fallthrough hint must not recommend switching package manager when
    /// the repo has already declared which one it requires.
    #[test]
    fn npm_fallthrough_hint_respects_a_repo_pinned_package_manager() {
        let pinned = classify_install_error(
            "npm",
            Some(1),
            "npm error something unrecognised\nnpm error \"packageManager\": \"yarn@4.13.0\"\n",
            "Dependency install failed",
        );
        let s = pinned.suggestion.unwrap_or_default();
        assert!(!s.contains("switch the package manager"), "got {s}");
        assert!(s.contains("pins its own package manager"), "got {s}");

        // …but an ordinary npm failure still gets the pnpm nudge.
        let free = classify_install_error(
            "npm",
            Some(1),
            "npm error something unrecognised and unrelated\n",
            "Dependency install failed",
        );
        assert!(free
            .suggestion
            .unwrap_or_default()
            .contains("switch the package manager"));
    }

    #[test]
    fn classify_install_error_recognises_yarn4_engines_mismatch() {
        // Real stderr from round-3 rocketchat trial: Yarn 4 bails with
        // "does not satisfy the required version" before resolution.
        let err = classify_install_error(
            "yarn",
            Some(1),
            "➤ YN0000: · Yarn 4.12.0\n\
             ➤ YN0000: ┌ Project validation\n\
             ➤ YN0000: │ The current Node version v25.7.0 does not satisfy the required version 22.22.2.\n\
             ➤ YN0000: └ Completed\n\
             ➤ YN0000: · Failed with errors in 0s 1ms",
            "Dependency install failed",
        );
        assert!(
            err.title.contains("Node version"),
            "expected Node-version title, got {:?}",
            err.title,
        );
        let suggestion = err.suggestion.as_deref().unwrap_or_default();
        assert!(
            suggestion.contains("nvm install") || suggestion.contains("fnm install"),
            "missing version-manager hint in: {:?}",
            suggestion,
        );
        assert!(
            suggestion.contains("install.installCommand"),
            "missing install.installCommand short-circuit hint in: {:?}",
            suggestion,
        );
    }

    #[test]
    fn classify_install_error_recognises_yarn1_platform_optional_cache_miss() {
        // Real stderr from round-3 dashy trial. Yarn 1 tried to fetch
        // a Linux-arm64 binary on macOS-arm64 and hit its own cache
        // bug.
        let err = classify_install_error(
            "yarn",
            Some(1),
            "error https://registry.yarnpkg.com/@rollup/rollup-openbsd-x64/-/rollup-openbsd-x64-4.60.3.tgz: \
             ENOENT: no such file or directory, open \
             '/Users/u/Library/Caches/Yarn/v6/npm-@rollup-rollup-openbsd-x64-4.60.3-abc-integrity/node_modules/\
             @rollup/rollup-openbsd-x64/.yarn-tarball.tgz'",
            "Dependency install failed",
        );
        assert!(
            err.title.contains("Yarn 1") || err.title.contains("platform-optional"),
            "expected Yarn-1 cache-miss title, got {:?}",
            err.title,
        );
        let suggestion = err.suggestion.as_deref().unwrap_or_default();
        assert!(
            suggestion.contains("--ignore-optional"),
            "missing --ignore-optional hint in: {:?}",
            suggestion,
        );
    }

    #[test]
    fn classify_install_error_recognises_stale_workspace_symlinks() {
        // Real stderr from round-3 rocketchat trial mid-thrash:
        // "Error: While persisting /path → /node_modules/@pkg EEXIST: \
        //  file already exists, symlink '../../packages/x' -> '/path'"
        let err = classify_install_error(
            "yarn",
            Some(1),
            "➤ YN0001: │ Error: While persisting /repo/packages/http-router/ -> \
             /repo/node_modules/@rocket.chat/http-router EEXIST: file already exists, \
             symlink '../../packages/http-router' -> '/repo/node_modules/@rocket.chat/http-router'",
            "Dependency install failed",
        );
        assert!(
            err.title.contains("symlink") || err.title.contains("Stale"),
            "expected stale-symlink title, got {:?}",
            err.title,
        );
        let suggestion = err.suggestion.as_deref().unwrap_or_default();
        assert!(
            suggestion.contains("rm -rf node_modules"),
            "missing cleanup recipe in: {:?}",
            suggestion,
        );
    }

    #[test]
    fn classify_install_error_recognises_catalog() {
        let err = classify_install_error(
            "pnpm",
            Some(1),
            "ERR_PNPM_WORKSPACE_CATALOG  invalid version: catalog: in package.json",
            "Dependency install failed",
        );
        assert_eq!(err.title, "Catalog dependencies did not resolve");
        assert!(
            err.suggestion
                .as_deref()
                .unwrap_or_default()
                .contains("install.installCwd"),
            "missing --install-cwd hint in: {:?}",
            err.suggestion,
        );
    }

    #[test]
    fn classify_install_error_recognises_workspace_protocol() {
        let err = classify_install_error(
            "pnpm",
            Some(1),
            "ERR_PNPM_WORKSPACE_PKG_NOT_FOUND  workspace:* not found for foo@workspace:*",
            "Dependency install failed",
        );
        assert_eq!(err.title, "workspace:* dep didn't resolve");
    }

    #[test]
    fn classify_install_error_recognises_missing_pm() {
        let err = classify_install_error(
            "pnpm",
            None,
            "No such file or directory (os error 2)",
            "Dependency install failed to spawn",
        );
        assert!(err.title.contains("not installed"), "got {:?}", err.title);
    }

    #[test]
    fn classify_install_error_recognises_pnpm_strict_check() {
        // pnpm ≥9.3's packageManager strict-check bail (issue #170).
        let err = classify_install_error(
            "pnpm",
            Some(1),
            " ERROR  This project is configured to use npm because /repo/package.json has a \"packageManager\" field",
            "Dependency install failed",
        );
        assert!(err.title.contains("packageManager"), "got {:?}", err.title);
        assert!(
            err.suggestion.as_deref().unwrap_or("").contains("package-manager-strict"),
            "got {:?}",
            err.suggestion
        );
        // Some pnpm versions emit the short form with no "packageManager" tail.
        let err = classify_install_error(
            "pnpm",
            Some(1),
            " ERROR  This project is configured to use npm",
            "Dependency install failed",
        );
        assert!(err.title.contains("packageManager"), "got {:?}", err.title);
    }

    #[test]
    fn classify_install_error_recognises_unpublished_workspace_dep_404() {
        // Unpublished internal monorepo dep installed standalone (issue #171).
        let err = classify_install_error(
            "pnpm",
            Some(1),
            "ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@primer%2Fdoc-gen: Not Found - 404",
            "Dependency install failed",
        );
        assert_eq!(err.title, "A dependency doesn't exist on the registry");
        assert!(
            err.suggestion.as_deref().unwrap_or("").contains("--install-cwd"),
            "got {:?}",
            err.suggestion
        );

        let err = classify_install_error(
            "pnpm",
            Some(1),
            "ERR_PNPM_NO_MATCHING_VERSION  No matching version found for rollup-plugin-import-css@^0.0.0",
            "Dependency install failed",
        );
        assert_eq!(err.title, "A dependency doesn't exist on the registry");
    }

    #[test]
    fn classify_install_error_recognises_an_unrunnable_pinned_pm() {
        let err = classify_install_error(
            "pnpm",
            Some(1),
            "/Users/x/Library/Caches/node/corepack/v1/pnpm/12.3.4/bin/pnpm.cjs: \
             spawn Unknown system error -8\nError: spawn ENOEXEC",
            "Dependency install failed",
        );
        assert_eq!(err.title, "`pnpm` could not run the version this repo pins");
        assert!(
            err.suggestion.as_deref().unwrap().contains("packageManager"),
            "the advice has to name the pin, not the shim"
        );
    }

    /// The load-bearing negative: the arm sits ahead of the missing-binary
    /// arm, whose match is broad enough to swallow it, so it must not have
    /// widened in the other direction and started claiming an ordinary missing
    /// pnpm.
    #[test]
    fn a_missing_package_manager_is_still_a_missing_package_manager() {
        let err = classify_install_error(
            "pnpm",
            Some(127),
            "sh: pnpm: command not found",
            "Dependency install failed",
        );
        assert_eq!(err.title, "`pnpm` not installed on this machine");
    }

    #[test]
    fn registry_flags_render_both_spellings() {
        use std::collections::BTreeMap;
        let mut m = BTreeMap::new();
        m.insert("default".to_string(), "https://registry.npmjs.org/".to_string());
        m.insert("@nulogy".to_string(), "https://registry.npmjs.org/".to_string());
        // A leading `@` is optional in the manifest; the flag always has one.
        m.insert("acme".to_string(), "https://npm.acme.dev/".to_string());

        let pnpm = registry_flags(&m, PackageManager::Pnpm);
        assert!(pnpm.contains(&"--config.registry=https://registry.npmjs.org/".to_string()), "{pnpm:?}");
        assert!(pnpm.contains(&"--config.@nulogy:registry=https://registry.npmjs.org/".to_string()), "{pnpm:?}");
        assert!(pnpm.contains(&"--config.@acme:registry=https://npm.acme.dev/".to_string()), "{pnpm:?}");

        // npm reads the plain form; the `--config.` prefix is pnpm's.
        let npm = registry_flags(&m, PackageManager::Npm);
        assert!(npm.contains(&"--registry=https://registry.npmjs.org/".to_string()), "{npm:?}");
        assert!(npm.contains(&"--@nulogy:registry=https://registry.npmjs.org/".to_string()), "{npm:?}");
    }

    /// A `BTreeMap`, so the emitted order is stable. An install line that
    /// differs run to run is a build that cannot be compared to its
    /// predecessor.
    #[test]
    fn registry_flags_are_ordered() {
        use std::collections::BTreeMap;
        let mut m = BTreeMap::new();
        m.insert("zeta".to_string(), "https://z/".to_string());
        m.insert("alpha".to_string(), "https://a/".to_string());
        let a = registry_flags(&m, PackageManager::Pnpm);
        let b = registry_flags(&m, PackageManager::Pnpm);
        assert_eq!(a, b);
        assert_eq!(a[0], "--config.@alpha:registry=https://a/");
    }

    /// Yarn and bun cannot be handed a scoped registry on the command line
    /// (measured: bun 1.2.9 ignores `--@scope:registry=` and resolves from
    /// npmjs anyway; yarn 3.8.3 refuses the env-var spelling of `npmScopes`).
    /// The load-bearing half is that the key does not silently do nothing.
    #[test]
    fn registry_scope_is_reported_where_it_cannot_be_delivered() {
        use std::collections::BTreeMap;
        let mut m = BTreeMap::new();
        m.insert("default".to_string(), "https://registry.npmjs.org/".to_string());
        m.insert("@nulogy".to_string(), "https://npm.acme.dev/".to_string());

        // bun: base entry only, and it says so.
        let bun = registry_flags(&m, PackageManager::Bun);
        assert_eq!(bun, vec!["--registry=https://registry.npmjs.org/".to_string()]);
        let warns = registry_support_warnings(&m, PackageManager::Bun);
        assert_eq!(warns.len(), 1, "{warns:?}");
        assert_eq!(warns[0].code, "registry_scope_unsupported");
        assert!(warns[0].message.contains("@nulogy"), "{:?}", warns[0].message);

        // yarn: no flags at all, the base entry rides the environment.
        assert!(registry_flags(&m, PackageManager::Yarn).is_empty());
        let env = registry_env(&m, PackageManager::Yarn);
        assert!(env.contains(&(
            "YARN_NPM_REGISTRY_SERVER".to_string(),
            "https://registry.npmjs.org/".to_string()
        )), "{env:?}");
        assert!(env.contains(&(
            "npm_config_registry".to_string(),
            "https://registry.npmjs.org/".to_string()
        )), "{env:?}");
        assert_eq!(registry_support_warnings(&m, PackageManager::Yarn).len(), 1);

        // The negative that keeps this from being a blanket warning: npm and
        // pnpm take the scope, so neither warns.
        assert!(registry_support_warnings(&m, PackageManager::Npm).is_empty());
        assert!(registry_support_warnings(&m, PackageManager::Pnpm).is_empty());
        assert!(registry_env(&m, PackageManager::Npm).is_empty());
    }

    /// A base-only map is fully deliverable on every manager, so nothing warns.
    #[test]
    fn registry_base_entry_never_warns() {
        use std::collections::BTreeMap;
        let mut m = BTreeMap::new();
        m.insert("*".to_string(), "https://npm.acme.dev/".to_string());
        for pm in [
            PackageManager::Npm,
            PackageManager::Pnpm,
            PackageManager::Yarn,
            PackageManager::Bun,
        ] {
            assert!(
                registry_support_warnings(&m, pm).is_empty(),
                "{pm:?} warned about a base-registry entry"
            );
        }
        assert_eq!(
            registry_env(&m, PackageManager::Yarn)[0].0,
            "YARN_NPM_REGISTRY_SERVER"
        );
    }

    /// The auth suggestion sends people to `install.registry`; on a manager
    /// that cannot take a scope it has to say so, or the advice is a dead end.
    #[test]
    fn auth_suggestion_names_the_scope_limit_for_yarn_and_bun() {
        let stderr = "npm ERR! code E401\nnpm ERR! 401 Unauthorized - GET https://registry.acme.io/foo";
        for pm in ["yarn", "bun"] {
            let err = classify_install_error(pm, Some(1), stderr, "Dependency install failed");
            let s = err.suggestion.unwrap_or_default();
            assert!(s.contains("npm and pnpm only"), "{pm}: {s}");
        }
        // The negative: npm and pnpm get the plain advice with no caveat.
        for pm in ["npm", "pnpm"] {
            let err = classify_install_error(pm, Some(1), stderr, "Dependency install failed");
            let s = err.suggestion.unwrap_or_default();
            assert!(!s.contains("npm and pnpm only"), "{pm}: {s}");
            assert!(s.contains("registry:"), "{pm}: {s}");
        }
    }

    #[test]
    fn classify_install_error_recognises_auth() {
        let err = classify_install_error(
            "npm",
            Some(1),
            "npm ERR! code E401\nnpm ERR! 401 Unauthorized - GET https://registry.acme.io/foo",
            "Dependency install failed",
        );
        assert_eq!(err.title, "Registry auth required");
    }

    #[test]
    fn read_package_manager_field_parses_yarn_berry() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"name":"x","packageManager":"yarn@4.14.1"}"#,
        )
        .unwrap();
        assert_eq!(
            read_package_manager_field(dir.path()),
            Some(PackageManager::Yarn),
        );
    }

    #[test]
    fn read_package_manager_field_strips_integrity_suffix() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"packageManager":"pnpm@10.33.0+sha512.10568bb4a6afb58c9eb3630"}"#,
        )
        .unwrap();
        assert_eq!(
            read_package_manager_field(dir.path()),
            Some(PackageManager::Pnpm),
        );
    }

    #[test]
    fn read_package_manager_field_returns_none_for_missing_or_invalid() {
        let dir = tempfile::tempdir().unwrap();
        // No package.json at all.
        assert_eq!(read_package_manager_field(dir.path()), None);
        // package.json without the field.
        fs::write(dir.path().join("package.json"), r#"{"name":"x"}"#).unwrap();
        assert_eq!(read_package_manager_field(dir.path()), None);
        // Field exists but the pm name isn't one we recognise.
        fs::write(
            dir.path().join("package.json"),
            r#"{"packageManager":"deno@1.40.0"}"#,
        )
        .unwrap();
        assert_eq!(read_package_manager_field(dir.path()), None);
    }

    #[test]
    fn classify_install_error_recognises_engine_mismatch() {
        let err = classify_install_error(
            "pnpm",
            Some(1),
            " ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)\n\nYour Node version is incompatible with \"/repo\".\n\nExpected version: 24\nGot: v25.7.0\n",
            "Dependency install failed",
        );
        assert!(
            err.title.contains("Node version"),
            "got title: {}",
            err.title,
        );
        assert!(
            err.suggestion
                .as_deref()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .contains("node"),
        );
    }

    #[test]
    fn classify_install_error_recognises_a_missing_catalog_entry() {
        let err = classify_install_error(
            "pnpm",
            Some(1),
            " ERR_PNPM_CATALOG_ENTRY_NOT_FOUND_FOR_SPEC  No catalog entry 'react' was found for catalog 'default'.",
            "Dependency install failed",
        );
        assert_eq!(err.title, "Catalog dependencies did not resolve");
    }

    #[test]
    fn classify_install_error_prefers_the_pnpm_version_to_catalog_text() {
        // A repo that uses catalogs prints `catalog:` beside an unrelated error.
        let err = classify_install_error(
            "pnpm",
            Some(1),
            "Progress: resolved 1\n  dependencies: react catalog:\nERR_PNPM_UNSUPPORTED_ENGINE\n  × Unsupported engine for /repo: wanted: {\"pnpm\":\">=10.0.0 <11.0.0\"} (current: {\"node\":\"26.3.0\",\"pnpm\":\"12.28.0\"})",
            "Dependency install failed",
        );
        assert_ne!(err.title, "Catalog dependencies did not resolve");
        assert!(err.suggestion.as_deref().unwrap_or_default().contains("install.packageManager"), "{err:?}");
    }

    #[test]
    fn classify_install_error_recognises_corepack_required() {
        let err = classify_install_error(
            "yarn",
            Some(1),
            "error This project's package.json defines \"packageManager\": \"yarn@4.14.1\". However the current global version of Yarn is 1.22.22.\n\nPresence of the \"packageManager\" field indicates that the project is meant to be used with Corepack, a tool included by default with all official Node.js distributions starting from 16.9 and 14.19.\n\nCorepack must currently be enabled by running corepack enable in your terminal. For more information, check out https://yarnpkg.com/corepack.",
            "Dependency install failed",
        );
        assert!(
            err.title.contains("Corepack"),
            "got title: {}",
            err.title,
        );
        assert!(
            err.suggestion
                .as_deref()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .contains("corepack enable"),
        );
    }

    #[test]
    fn classify_install_error_falls_through_for_unknown() {
        let err = classify_install_error(
            "npm",
            Some(1),
            "some weird error nobody anticipated",
            "Dependency install failed",
        );
        assert_eq!(err.title, "Dependency install failed");
        // Stderr head is now in `detail` (where it can render in
        // `_status.md`), and `suggestion` carries a generic pointer to
        // the install log. Without the stderr making it into the
        // surfaced output, an install failure that doesn't match a
        // known classifier pattern would be undiagnosable.
        assert!(err.detail.contains("weird error"), "detail: {}", err.detail);
        assert!(
            err.suggestion
                .as_deref()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .contains("install"),
        );
    }

    #[test]
    fn pathdiff_from_common_parent() {
        let from = Path::new("/repo/.statecraft-import-scratch/abc");
        let to = Path::new("/repo/components/ui/button.tsx");
        assert_eq!(
            pathdiff_from(from, to).to_string_lossy().replace('\\', "/"),
            "../../components/ui/button.tsx"
        );
    }

    #[test]
    fn react_externals_are_identity_only() {
        // Issue #280. Identity is what a second copy would break: the frame's
        // own React root, react-live's eval, and the router provider the
        // canvas mounts above the JSX.
        let externals = default_externals(Framework::React, &[]);
        for spec in [
            "react",
            "react-dom",
            "react/jsx-runtime",
            "react-router-dom",
            "wouter",
            "next/link",
        ] {
            assert!(externals.iter().any(|e| e == spec), "missing {spec}");
        }
        // The version-preference half is NOT externalised any more. A repo on
        // disk has already resolved these, and a hand-typed pin here could
        // only be a stale default — styled-components sat a major behind for
        // three years with nothing watching.
        for spec in react_dropped_externals() {
            assert!(
                !externals.iter().any(|e| e == spec),
                "{spec} should be inlined from the repo, not externalised",
            );
        }
        // Vue specifiers must not leak into the React list.
        assert!(!externals.iter().any(|e| e == "vue"));
    }

    #[test]
    fn a_user_peer_re_externalises_a_dropped_specifier() {
        // Dropping the default does not remove the lever. An author who wants
        // a version other than the repo's says so with `peers:`, and the
        // specifier is externalised again so the frame importmap resolves it.
        let externals = default_externals(
            Framework::React,
            &["styled-components".to_string()],
        );
        assert!(externals.iter().any(|e| e == "styled-components"));
    }

    #[test]
    fn identity_and_dropped_partition_the_react_pins() {
        // The two lists must not overlap, or the dropped-specifier message
        // would fire for a package we still supply. `check-peer-parity`
        // asserts the other half — that together they cover every
        // `externalSpec` in `host-peers.json`.
        let identity = identity_externals(Framework::React);
        for spec in react_dropped_externals() {
            assert!(
                !identity.iter().any(|id| id == spec),
                "{spec} is in both lists",
            );
        }
        assert!(!default_vue_version().is_empty());
        assert!(!externals_without_default_export().is_empty());
        assert!(is_locked_peer_specifier("react"));
        assert!(is_locked_peer_specifier("react/jsx-runtime"));
        assert!(!is_locked_peer_specifier("styled-components"));
    }

    #[test]
    fn vue_externals_include_vue_and_exclude_react() {
        // All four Vue pins are identity, so issue #280 dropped nothing here.
        // `@vue/shared` included: it moves in lockstep with `vueVersion`, and
        // inlining it at the repo's version beside a `vue` pinned at ours is a
        // mismatch nothing would report.
        let externals = default_externals(Framework::Vue, &[]);
        assert!(externals.iter().any(|e| e == "vue"));
        assert!(externals.iter().any(|e| e == "@vue/shared"));
        // React specifiers must not leak into the Vue baseline. The host
        // importmap on a Vue project doesn't ship React, so externalising
        // them would leave bare unresolvable specifiers in the bundle.
        assert!(!externals.iter().any(|e| e == "react"));
        assert!(!externals.iter().any(|e| e == "react-dom"));
        assert!(!externals.iter().any(|e| e == "@radix-ui/react-slot"));
    }

    #[test]
    fn user_peers_appended_after_baseline() {
        let externals = default_externals(
            Framework::Vue,
            &["@my-org/vue-charts".to_string(), "vue".to_string()],
        );
        // Baseline first.
        assert_eq!(externals[0], "vue");
        // User peer not already in baseline appended.
        assert!(externals.iter().any(|e| e == "@my-org/vue-charts"));
        // Duplicate (`vue` already in baseline) not re-appended.
        assert_eq!(externals.iter().filter(|e| *e == "vue").count(), 1);
    }

    #[test]
    fn framework_from_str_or_default_handles_missing_and_unknown() {
        assert!(matches!(Framework::from_str_or_default(None), Framework::React));
        assert!(matches!(Framework::from_str_or_default(Some("react")), Framework::React));
        assert!(matches!(Framework::from_str_or_default(Some("vue")), Framework::Vue));
        // Unknown values fall back to React (defensive: shouldn't happen
        // since the CLI value_parser is closed-set, but old sidecars or
        // hand-edited data could carry junk).
        assert!(matches!(Framework::from_str_or_default(Some("svelte")), Framework::React));
    }

    // ---- #267: fonts and icons do not travel with a bundle ----


    #[test]
    fn unocss_is_detected_from_a_specifier_not_from_any_mention() {
        // The real shapes, from elk and jellyfin-vue.
        assert!(plugins_source_imports_unocss(
            "import UnoCSS from 'unocss/vite';\nexport default [UnoCSS({ configFile: 'unocss.config.ts' })];"
        ));
        assert!(plugins_source_imports_unocss(
            "import UnoCSS from \"unocss/vite\";\nimport presetWind3 from '@unocss/preset-wind3';\nexport default [UnoCSS({ presets: [presetWind3()] })];"
        ));
        assert!(plugins_source_imports_unocss("const p = await import('unocss/vite');"));

        // The false positive that used to break the build: a bare
        // `contains("unocss")` put `virtual:uno.css` in the entry with no plugin
        // to serve it, and the build died on an import the author never wrote.
        assert!(!plugins_source_imports_unocss(
            "// we used to use unocss here, now we don't\nexport default [];"
        ));
        assert!(!plugins_source_imports_unocss(
            "/* unocss was removed in #123 */\nexport default [];"
        ));
        assert!(!plugins_source_imports_unocss(
            "import vue from '@vitejs/plugin-vue';\nconst unocssEnabled = false;\nexport default [vue()];"
        ));
        // A config file named after it is not the plugin.
        assert!(!plugins_source_imports_unocss(
            "import x from './load';\nexport default [x('unocss.config.ts')];"
        ));
        // A quote inside a comment must not desynchronise the scan.
        assert!(plugins_source_imports_unocss(
            "// don't panic\nimport UnoCSS from 'unocss/vite';\nexport default [UnoCSS()];"
        ));
    }

    #[test]
    fn strip_js_comments_leaves_string_contents_alone() {
        assert_eq!(
            strip_js_comments("const u = 'https://example.com/a'; // trailing"),
            "const u = 'https://example.com/a'; "
        );
        assert_eq!(strip_js_comments("a/* b */c"), "ac");
    }

    #[test]
    fn a_safelist_only_unocss_block_does_not_wire_a_second_plugin() {
        // jellyfin-vue's shape: the author's own `UnoCSS({ configFile })` in
        // `pluginsSource:` is the only route to a config inside a workspace
        // package, so a `safelist:`-only block must feed it, not duplicate it.
        let safelist_only = UnocssBuildSpec {
            config: None,
            globals_css: vec![],
            presets: vec![],
            safelist: vec!["i-mdi:server".to_string()],
        };
        assert!(!safelist_only.wires_the_plugin());
        // No second plugin, but the CSS still has to reach the bundle. With the
        // author's plugin live in `pluginsSource:` (unocss_active = true), this
        // block must contribute `virtual:uno.css`, because nothing else will.
        // It used to contribute nothing, which is why elk shipped 170 B.
        assert_eq!(
            compute_entry_imports(None, &[], false, Some(&safelist_only), true),
            vec!["virtual:uno.css".to_string()],
            "the import follows the plugin, and the plugin can come from pluginsSource"
        );
        assert!(
            compute_entry_imports(None, &[], false, Some(&safelist_only), false).is_empty(),
            "with no UnoCSS anywhere in the build there is nothing to import"
        );

        let wired = UnocssBuildSpec {
            config: Some("uno.config.ts".to_string()),
            ..safelist_only.clone()
        };
        assert!(wired.wires_the_plugin());
        assert_eq!(
            compute_entry_imports(None, &[], false, Some(&wired), true),
            vec!["virtual:uno.css".to_string()]
        );
    }


    /// A repo that ships a webfont, which is the precondition every existing
    /// `font_family_not_bundled` test was written under and never had to say.
    /// Held for the test's lifetime so the directory is not swept early.
    fn repo_with_a_webfont() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("public/fonts")).unwrap();
        std::fs::write(dir.path().join("public/fonts/Inter.woff2"), b"\0").unwrap();
        dir
    }

    #[test]
    fn missing_font_face_is_reported_and_a_declared_one_is_not() {
        let repo = repo_with_a_webfont();
        // The shape KonomiTV ships: Vuetify asks for Roboto, nothing declares it.
        let css = b".v-application{font-family:Roboto,sans-serif}";
        let w = scan_missing_font_faces(css, repo.path(), &[], false).expect("Roboto is undeclared");
        assert_eq!(w.code, "font_family_not_bundled");
        assert!(w.message.contains("Roboto"), "{}", w.message);

        // The same stylesheet once the face is included, which is what
        // `import '@mdi/font/css/...'` produces: an inlined data-URI face.
        let fixed = b"@font-face{font-family:Roboto;src:url(data:font/woff2;base64,AA)}                      .v-application{font-family:Roboto,sans-serif}";
        assert!(scan_missing_font_faces(fixed, repo.path(), &[], false).is_none());

        // And the other supported route: declared in the manifest's `fonts:`.
        assert!(scan_missing_font_faces(css, repo.path(), &["Roboto".to_string()], false).is_none());
    }

    #[test]
    fn a_family_that_is_a_css_function_or_variable_is_not_reported() {
        // LibreChat's CSS when Tailwind 4 did not run: `--theme(...)` is left
        // in, and a comma split printed `--theme(--default-font-family`.
        let repo = repo_with_a_webfont();
        let css = b"html{font-family:--theme(--default-font-family, ui-sans-serif, system-ui)}\
                    body{font-family:var(--font-sans), Inter}\
                    code{font:12px/1.5 theme(fontFamily.mono)}\
                    pre{font-family:--mono}";
        assert!(scan_missing_font_faces(css, repo.path(), &[], false).is_none());

        // A real family next to them is still reported, and named cleanly.
        let mixed = b"html{font-family:--theme(--default-font-family, ui-sans-serif)}p{font-family:Roboto}";
        let w = scan_missing_font_faces(mixed, repo.path(), &[], false).expect("Roboto is undeclared");
        assert!(w.message.contains("Roboto"), "{}", w.message);
        assert!(!w.message.contains("--theme"), "{}", w.message);
    }

    // ---- issue #303: the repo has no webfont to be missing -----------------

    #[test]
    fn a_repo_with_no_webfont_anywhere_is_not_short_of_one() {
        // `dailydotdev/apps`, verbatim: real named faces in a system stack, and
        // no `next/font`, no `@font-face`, nothing under `public/`. Our bundle
        // already behaves exactly as the product does, so adding a `fonts:` URL
        // would make the frames differ FROM the product.
        let css = b"body{font-family:'Helvetica Neue',Arial}code{font-family:'Fira Code'}";
        let bare = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bare.path().join("src")).unwrap();
        std::fs::write(bare.path().join("src/app.tsx"), "export const x = 1;").unwrap();
        assert!(scan_missing_font_faces(css, bare.path(), &[], false).is_none());

        // The positive control on the same bytes: the moment the repo does have
        // a face, the missing one is a real defect again.
        let repo = repo_with_a_webfont();
        let w = scan_missing_font_faces(css, repo.path(), &[], false).expect("should fire");
        assert!(w.message.contains("Helvetica Neue"), "{}", w.message);
    }

    #[test]
    fn a_repo_that_loads_a_font_without_shipping_the_file_still_counts() {
        // Two ways to load a face and leave no font file behind. Missing either
        // would silence a true warning, which is the expensive direction.
        for (name, body) in [
            ("src/theme.css", "@font-face{font-family:Foo;src:url(https://cdn/x.woff2)}"),
            ("src/font.ts", "import { Inter } from 'next/font/google';"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(dir.path().join("src")).unwrap();
            std::fs::write(dir.path().join(name), body).unwrap();
            assert!(repo_ships_a_webfont(dir.path()), "{name}");
        }
    }

    #[test]
    fn the_webfont_probe_does_not_walk_node_modules() {
        // Nearly every repo has a `.woff2` somewhere under `node_modules`, so
        // counting it would make the probe answer "yes" for everything and
        // quietly restore the pre-#303 behaviour.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        std::fs::write(dir.path().join("node_modules/pkg/x.woff2"), b"\0").unwrap();
        assert!(!repo_ships_a_webfont(dir.path()));
    }

    // ---- issue #295: a data-URI mask is a glyph source ---------------------

    #[test]
    fn a_data_uri_mask_icon_is_a_glyph_source() {
        // `frappe-ui`'s `iconPackPlugin` emits 196 `.lucide-*` utilities whose
        // `mask-image` is a percent-encoded `data:image/svg+xml`. The icons are
        // bundled and render correctly; the three older routes find none of
        // them, because there is no `@font-face`, no preset output, and the SVG
        // is inside a URI rather than a JS path literal.
        let js = b"export{F as Icon};";
        let css = br#".lucide-check{mask-image:url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E")}"#;
        assert!(scan_missing_icon_source(js, Some(css), &["Icon".to_string()], false).is_none());

        // `-webkit-mask-image` and `background-image` carry glyphs the same way.
        for prop in ["-webkit-mask-image", "background-image"] {
            let css = format!(".i{{{prop}:url(data:image/svg+xml;base64,AAA)}}");
            assert!(
                scan_missing_icon_source(js, Some(css.as_bytes()), &["Icon".to_string()], false)
                    .is_none(),
                "{prop}"
            );
        }
    }

    #[test]
    fn an_svg_file_on_a_mask_is_a_glyph_source() {
        // Vite keeps an SVG of 4 KB or more as a file, so the mask points at it.
        let js = b"export{F as Icon};";
        let css = br#".i-check{mask-image:url("./assets/check-a1b2.svg?v=1")}"#;
        assert!(scan_missing_icon_source(js, Some(css), &["Icon".to_string()], false).is_none());
        let css = br#".i-check{mask-image:url(./assets/check-a1b2.png)}"#;
        assert!(scan_missing_icon_source(js, Some(css), &["Icon".to_string()], false).is_some());
    }

    #[test]
    fn an_unrelated_data_uri_does_not_suppress_the_icon_check() {
        // The negative control for #295. A `data:image/svg+xml` in a `border-image`
        // or inside a font `src:` is not an icon set, and a blanket whole-file
        // `contains` would take the check off for the whole design system on the
        // strength of one decorative rule. So the scan is anchored to the three
        // properties that can actually draw a glyph.
        let js = b"export{F as Icon};";
        let css = br#".card{border-image:url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E")}"#;
        let w = scan_missing_icon_source(js, Some(css), &["Icon".to_string()], false);
        assert!(w.is_some(), "an unrelated data URI silenced the check");
    }

    #[test]
    fn the_font_shorthand_is_read_not_just_font_family() {
        let repo = repo_with_a_webfont();
        // Vuetify's MDI rule names its face only in a `font:` shorthand. A
        // `font-family:`-only scan is silent on the repo the issue is about.
        let css = br#".mdi:before{font:normal normal normal 24px/1 "Material Design Icons"}"#;
        let w = scan_missing_font_faces(css, repo.path(), &[], false).expect("shorthand family is a request");
        assert!(w.message.contains("Material Design Icons"), "{}", w.message);
    }

    #[test]
    fn generic_families_and_important_are_not_faces() {
        let repo = repo_with_a_webfont();
        // `!important` belongs to the declaration rather than the family list.
        // Left in place, `monospace!important` reads as an undeclared face.
        let css = b"code{font-family:monospace!important}body{font-family:system-ui,sans-serif}";
        assert!(scan_missing_font_faces(css, repo.path(), &[], false).is_none());
    }

    #[test]
    fn only_the_first_family_of_a_stack_is_a_request() {
        let repo = repo_with_a_webfont();
        // The rest of a stack is a fallback by definition. Reporting Helvetica
        // here would be reporting the thing that is working as designed.
        let css = b"@font-face{font-family:Inter}body{font-family:Inter,Helvetica,Arial}";
        assert!(scan_missing_font_faces(css, repo.path(), &[], false).is_none());
    }

    #[test]
    fn frame_supplied_families_are_not_missing() {
        let repo = repo_with_a_webfont();
        // Every frame links Inter / JetBrains Mono / Switzer, so a bundle that
        // names one is not short of anything.
        let css = b"body{font-family:Inter,sans-serif}code{font-family:'JetBrains Mono'}";
        assert!(scan_missing_font_faces(css, repo.path(), &[], false).is_none());
    }

    #[test]
    fn an_icon_set_is_told_apart_from_a_component_that_contains_one() {
        // Measured across 324 scope names in 44 real manifests. A library
        // namespaces its icon set with a short prefix; an application names its
        // component in words.
        for yes in ["Icon", "VIcon", "VaIcon", "JIcon", "ElIcon", "NIcon", "QIcon"] {
            assert!(names_an_icon_set(yes), "{yes} is an icon set");
        }
        for no in ["IconButton", "PriorityIcon", "IconWrapper", "Button", "Card"] {
            assert!(!names_an_icon_set(no), "{no} is not an icon set");
        }
    }

    #[test]
    fn an_empty_scope_over_a_component_bundle_is_reported() {
        let exports: Vec<String> = ["RkButton", "RkCard", "RkModal"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let w = scan_scope_empty(&[], None, &exports).expect("nothing can render");
        assert_eq!(w.code, "scope_empty");
        assert!(w.message.contains("RkButton"), "{}", w.message);
        assert!(w.message.contains("exports.txt"), "{}", w.message);
    }

    #[test]
    fn scope_empty_stays_silent_where_an_empty_scope_is_correct() {
        let exports: Vec<String> = vec!["RkButton".to_string()];
        // A populated scope is the answer to this warning.
        assert!(scan_scope_empty(&["RkButton".to_string()], None, &exports).is_none());
        // A namespace alias binds the whole module, so `scope:` can be empty.
        assert!(scan_scope_empty(&[], Some("Rk"), &exports).is_none());
        // A CSS-only / token-only design system exports no components, and an
        // unreadable bundle scans to the same empty list — silence is honest
        // for both.
        assert!(scan_scope_empty(&[], None, &[]).is_none());
        // A live utility/token library whose entry exports only helpers.
        // `extract_named_exports` does no component detection, so these reach
        // here; an empty `scope:` is the right answer for them.
        let helpers: Vec<String> = ["cn", "useToast", "buttonVariants"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert!(scan_scope_empty(&[], None, &helpers).is_none());
    }

    #[test]
    fn scope_empty_rides_the_shared_manifest_aware_scan() {
        // The warning has to reach BOTH the daemon build loop and CI publish,
        // and this helper is the one seam they share. Called directly it is a
        // unit test of a private fn; called here it proves the wiring.
        let exports: Vec<String> = vec!["RkButton".to_string()];
        // No CSS and no entry source, so only the scope check has anything to
        // say; the repo root and entry path are the two arms' inputs and both
        // arms are inert here.
        let tmp = tempfile::tempdir().unwrap();
        let entry = tmp.path().join("src/index.ts");
        let ws = scan_manifest_aware_warnings(
            b"const a=1",
            None,
            tmp.path(),
            &entry,
            None,
            &[],
            None,
            &exports,
            &[],
            false,
        );
        assert!(
            ws.iter().any(|w| w.code == "scope_empty"),
            "got {:?}",
            ws.iter().map(|w| &w.code).collect::<Vec<_>>()
        );
    }

    #[test]
    fn an_icon_component_with_no_glyph_source_is_reported() {
        let scope = vec!["VaCard".to_string(), "VaIcon".to_string()];
        let w = scan_missing_icon_source(b"const a=1", Some(b".x{color:red}"), &scope, false)
            .expect("VaIcon has nothing to draw with");
        assert_eq!(w.code, "icon_source_not_bundled");
        assert!(w.message.contains("VaIcon"), "{}", w.message);
    }

    #[test]
    fn each_glyph_source_silences_the_icon_warning() {
        let scope = vec!["VIcon".to_string()];
        let js = b"const a=1";
        // 1. an inlined face in the bundle's own CSS
        let face = b"@font-face{font-family:X;src:url(data:font/woff2;base64,AA)}";
        assert!(scan_missing_icon_source(js, Some(face), &scope, false).is_none());
        // 2. UnoCSS icon-preset output
        let preset = b".i-mdi\\:server{--un-icon:url(...)}";
        assert!(scan_missing_icon_source(js, Some(preset), &scope, false).is_none());
        // 3. the manifest declaring `fonts:` / `stylesheets:`
        assert!(scan_missing_icon_source(js, Some(b".x{}"), &scope, true).is_none());
    }

    #[test]
    fn an_inline_svg_icon_set_is_not_missing_its_glyphs() {
        // The shadcn built-in bundle (lucide-react) carries 1,119 path
        // literals; every non-icon bundle measured carries 0 to 3.
        let mut js = String::from("const icons=[");
        for i in 0..SVG_ICON_PATH_MIN + 1 {
            js.push_str(&format!("{{d:\"M{i} 2a10 10 0 1 0 20 0\"}},"));
        }
        js.push_str("];");
        let scope = vec!["Icon".to_string()];
        assert!(scan_missing_icon_source(js.as_bytes(), Some(b".x{}"), &scope, false).is_none());
    }

    /// The vue3-carousel shape from issue #271: an `icons` map of four
    /// Material-style chevrons, the component that reads it, and the export map
    /// that names it `Icon`.
    fn carousel_shaped_bundle(gap: usize) -> String {
        let mut js = String::from(
            "const icons = {\n  arrowDown: \"M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z\",\n  \
             arrowLeft: \"M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6 1.41-1.41z\",\n  \
             arrowRight: \"M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z\",\n  \
             arrowUp: \"M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z\"\n};\n",
        );
        js.push_str(&"const filler = 0;\n".repeat(gap));
        js.push_str("const Fe = defineComponent({ setup(e) { return () => h(\"path\", { d: icons[e.name] }); } });\n");
        js.push_str("export {\n  Bt as Carousel,\n  Fe as Icon,\n  Vt as Pagination\n};\n");
        js
    }

    #[test]
    fn an_icon_component_that_draws_its_own_glyphs_is_not_missing_them() {
        // vue3-carousel: 4 path literals, 36 short of SVG_ICON_PATH_MIN, but
        // 119 bytes from the binding the export map calls `Icon`.
        let js = carousel_shaped_bundle(0);
        let scope = vec!["Carousel".to_string(), "Icon".to_string()];
        assert!(
            scan_missing_icon_source(js.as_bytes(), Some(b".x{}"), &scope, false).is_none(),
            "the component owns the glyphs it draws"
        );
    }

    #[test]
    fn incidental_art_far_from_the_icon_component_still_reports() {
        // TeyvatGuide and demo-vuetify: the same handful of path literals, but
        // they are somebody else's logo and the icon component is a Vuetify
        // VIcon with no font behind it.
        let js = carousel_shaped_bundle(ICON_GLYPH_PROXIMITY_BYTES);
        assert!(
            js.len() > ICON_GLYPH_PROXIMITY_BYTES * 4,
            "the filler has to clear the window several times over"
        );
        let scope = vec!["Icon".to_string()];
        let w = scan_missing_icon_source(js.as_bytes(), Some(b".x{}"), &scope, false)
            .expect("paths this far from the binding are not the icon's glyphs");
        assert_eq!(w.code, "icon_source_not_bundled");
    }

    #[test]
    fn a_bare_exported_icon_name_resolves_without_an_alias() {
        // naive-ui-admin exports `NIcon` unmangled, so there is no `X as NIcon`
        // to read and the public name is the binding.
        let js = "const NIcon = defineComponent({ d: \"M12 2a10 10 0 1 0 20 0\" });\nexport { NIcon };";
        let scope = vec!["NIcon".to_string()];
        assert!(scan_missing_icon_source(js.as_bytes(), Some(b".x{}"), &scope, false).is_none());
    }

    #[test]
    fn the_export_map_binding_is_read_exactly() {
        let map = "export { Fe as Icon, Gn as IconButton, NIcon };";
        assert_eq!(exported_binding(map, "Icon"), Some("Fe"));
        assert_eq!(exported_binding(map, "IconButton"), Some("Gn"));
        // Exported under its own name, so there is no alias to find.
        assert_eq!(exported_binding(map, "NIcon"), None);
        // And a word-bounded search does not confuse the two.
        assert_eq!(word_positions("VIcon, Icon", "Icon"), vec![7]);
    }

    #[test]
    fn no_icon_component_in_scope_means_no_icon_warning() {
        let scope = vec!["Button".to_string(), "Card".to_string()];
        assert!(scan_missing_icon_source(b"const a=1", Some(b".x{}"), &scope, false).is_none());
        // A component that merely contains an icon is not an icon set.
        let contains = vec!["IconButton".to_string(), "PriorityIcon".to_string()];
        assert!(scan_missing_icon_source(b"const a=1", Some(b".x{}"), &contains, false).is_none());
    }

    #[test]
    fn the_unocss_safelist_module_is_scannable_and_mentions_manifest_classes() {
        let body = synthesise_unocss_safelist_module(&[], &["i-mdi:server".to_string()])
            .expect("the shared surface is never empty");
        assert!(body.contains("i-mdi:server"), "manifest classes ride along");
        assert!(body.contains("px-8"), "the shared Tailwind surface rides along too");
        assert!(
            body.contains("export const STATECRAFT_SAFELIST"),
            "a const survives comment-stripping minification; a comment does not"
        );
    }

    #[test]
    fn compute_entry_imports_appends_user_extras_to_engine_defaults() {
        let stylex = crate::importer::css_engines::lookup("stylex").unwrap();
        let got = compute_entry_imports(
            Some(stylex),
            &["./styles/reset.css".to_string()],
            false,
            None,
            false,
        );
        assert_eq!(
            got,
            vec![
                "virtual:stylex.css".to_string(),
                "./styles/reset.css".to_string(),
            ],
            "engine defaults come first; user extras append after",
        );
    }

    #[test]
    fn compute_entry_imports_replace_defaults_skips_engine_defaults() {
        let stylex = crate::importer::css_engines::lookup("stylex").unwrap();
        let got = compute_entry_imports(
            Some(stylex),
            &["virtual:stylex-renamed.css".to_string()],
            true,
            None,
            false,
        );
        assert_eq!(
            got,
            vec!["virtual:stylex-renamed.css".to_string()],
            "replace_defaults=true means only user list is used",
        );
    }

    #[test]
    fn compute_entry_imports_unocss_block_contributes_virtual_uno() {
        let uno = UnocssBuildSpec {
            config: None,
            globals_css: vec!["./src/styles/typography.css".to_string()],
            presets: Vec::new(),
                    safelist: vec![],
        };
        let got = compute_entry_imports(None, &[], false, Some(&uno), true);
        assert_eq!(
            got,
            vec![
                "virtual:uno.css".to_string(),
                "./src/styles/typography.css".to_string(),
            ],
            "UnoCSS block contributes virtual:uno.css + its own globals",
        );
    }

    #[test]
    fn compute_entry_imports_empty_for_engineless_bundle() {
        let got = compute_entry_imports(None, &[], false, None, false);
        assert!(got.is_empty(), "no engine + no overrides = no imports");
    }

    #[test]
    fn local_entry_synthesises_engine_imports_after_index_css() {
        // The synthesised bundle-entry.tsx imports './index.css' first
        // (Tailwind / globals layer), then the CSS-engine glue. Order
        // matters: engine-emitted CSS should override the reset layer,
        // not be overridden by it.
        let repo = std::path::PathBuf::from("/tmp/repo");
        let scratch = std::path::PathBuf::from("/tmp/repo/.statecraft-ci-build");
        let entry = std::path::PathBuf::from("/tmp/repo/src/index.ts");
        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &entry,
            None,
            None,
            None,
            None,
            None,
            None,
            Framework::React,
            &["virtual:stylex.css".to_string(), "./styles/reset.css".to_string()],
            None,
        )
        .unwrap();
        let css_idx = out.find("import './index.css';").unwrap();
        let stylex_idx = out.find("import \"virtual:stylex.css\";").unwrap();
        // The user wrote a repo-relative `./styles/reset.css`; from
        // the scratch dir (`.statecraft-ci-build/`) the rewrite turns
        // it into `../styles/reset.css`.
        let reset_idx = out.find("import \"../styles/reset.css\";").unwrap();
        assert!(css_idx < stylex_idx, "index.css must precede engine imports");
        assert!(stylex_idx < reset_idx, "engine defaults precede user extras");
    }

    #[test]
    fn local_entry_writes_inline_frame_and_rewrites_imports() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().to_path_buf();
        let scratch = repo.join(".statecraft-ci-build");
        std::fs::create_dir_all(&scratch).unwrap();
        let entry = repo.join("src/index.ts");
        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &entry,
            None,
            None,
            // Inline source with a repo-root-relative CSS import and a
            // bare-package provider import (which must pass through).
            Some(
                "import './src/styles/globals.css';\nimport { ThemeProvider } from '@acme/ui';\nexport default ({ children }) => <ThemeProvider>{children}</ThemeProvider>;",
            ),
            Some("tsx"),
            None,
            None,
            Framework::React,
            &[],
            None,
        )
        .unwrap();
        // The synthesised entry re-exports the inline frame as frameComponent,
        // with the explicit extension so the resolver finds it.
        assert!(out.contains("export { default as frameComponent } from './import-frame.tsx';"));
        // The scratch frame file exists with the chosen extension.
        let frame_path = scratch.join("import-frame.tsx");
        let frame = std::fs::read_to_string(&frame_path).unwrap();
        // Repo-relative CSS import rewritten to scratch-relative (one level up).
        assert!(
            frame.contains("import \"../src/styles/globals.css\";")
                || frame.contains("import '../src/styles/globals.css';"),
            "expected rewritten relative import, got:\n{frame}"
        );
        // Bare package specifier left untouched.
        assert!(frame.contains("from '@acme/ui'"));
    }

    #[test]
    fn local_entry_vue_frame_export_carries_vue_extension() {
        // Regression for #179 A1: a Vue frame is written as `import-frame.vue`,
        // but the bundle-entry used to export it extensionless (`./import-frame`),
        // which Vite couldn't resolve (`.vue` isn't a resolve-extension fallback),
        // so every Vue import with a frameSource failed to build.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().to_path_buf();
        let scratch = repo.join(".statecraft-ci-build");
        std::fs::create_dir_all(&scratch).unwrap();
        let entry = repo.join("src/index.ts");
        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &entry,
            None,
            None,
            Some("<script setup></script>\n<template><slot /></template>\n"),
            Some("vue"),
            None,
            None,
            Framework::Vue,
            &[],
            None,
        )
        .unwrap();
        assert!(
            out.contains("export { default as frameComponent } from './import-frame.vue';"),
            "Vue frame export must carry the .vue extension, got:\n{out}"
        );
        assert!(scratch.join("import-frame.vue").exists());
    }

    #[test]
    fn local_entry_emits_install_frame_from_path_and_inline_source() {
        // The app-install half of the frame contract: Vuetify et al install as
        // a plugin, and a wrapper component can't call `app.use()`. Both routes
        // must land the same `installFrame` named export.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().to_path_buf();
        let scratch = repo.join(".statecraft-ci-build");
        std::fs::create_dir_all(&scratch).unwrap();
        let entry = repo.join("src/index.ts");

        let install_abs = repo.join("src/frame-install.ts");
        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &entry,
            None,
            None,
            None,
            None,
            Some(&install_abs),
            None,
            Framework::Vue,
            &[],
            None,
        )
        .unwrap();
        assert!(
            out.contains("export { default as installFrame } from '../src/frame-install';"),
            "path form must re-export installFrame, got:\n{out}"
        );

        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &entry,
            None,
            None,
            None,
            None,
            None,
            Some("import './src/theme.css';\nexport default (app) => app;"),
            Framework::Vue,
            &[],
            None,
        )
        .unwrap();
        assert!(
            out.contains(
                "export { default as installFrame } from './import-frame-install.ts';"
            ),
            "inline form must re-export installFrame, got:\n{out}"
        );
        let written = std::fs::read_to_string(scratch.join("import-frame-install.ts")).unwrap();
        // Repo-relative imports rewritten to scratch-relative, same as frameSource.
        assert!(
            written.contains("../src/theme.css"),
            "inline install source must have its imports rewritten, got:\n{written}"
        );
    }

    #[test]
    fn local_entry_evaluates_install_frame_before_the_design_system() {
        // Issue #257. ESM evaluates a module's dependencies in the source order
        // of its import/export-from declarations, so the order of these lines is
        // part of the frame contract: the install module's body has to run
        // before any component module, or an ambient plugin install
        // (`setActivePinia(createPinia())`) can never be in place for a component
        // that calls a store at its own module scope. The scratch CSS still leads, so
        // the reset/globals layer keeps its place at the bottom of the cascade.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().to_path_buf();
        let scratch = repo.join(".statecraft-ci-build");
        std::fs::create_dir_all(&scratch).unwrap();
        let entry = repo.join("src/index.ts");
        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &entry,
            None,
            None,
            None,
            None,
            None,
            Some("export default (app) => app;"),
            Framework::Vue,
            &[],
            None,
        )
        .unwrap();
        let css = out.find("import './index.css';").expect("scratch css import");
        let install = out
            .find("export { default as installFrame } from './import-frame-install.ts';")
            .expect("installFrame re-export");
        let entry_re = out.find("export * from '").expect("entry re-export");
        assert!(
            css < install && install < entry_re,
            "order must be index.css -> installFrame -> entry, got:\n{out}"
        );
    }

    #[test]
    fn scan_unprocessed_tailwind_directives_flags_input_at_rules() {
        // #179 C1: input-only at-rules that never survive a real Tailwind run.
        assert!(scan_unprocessed_tailwind_directives(b".x{display:flex}").is_empty());
        assert_eq!(
            scan_unprocessed_tailwind_directives(b"@tailwind base;\n.x{}"),
            vec!["@tailwind"]
        );
        assert_eq!(
            scan_unprocessed_tailwind_directives(b".x{@apply flex;}"),
            vec!["@apply"]
        );
        assert_eq!(scan_unprocessed_tailwind_directives(b"@theme{}"), vec!["@theme"]);
        assert_eq!(
            scan_unprocessed_tailwind_directives(b"@custom-variant dark (&:is(.dark *));"),
            vec!["@custom-variant"]
        );
        // v4 entry, whitespace-insensitive.
        assert_eq!(
            scan_unprocessed_tailwind_directives(b"@import 'tailwindcss';"),
            vec!["@import \"tailwindcss\""]
        );
    }

    #[test]
    fn resolve_engine_import_spec_passes_through_virtual_and_bare_modules() {
        let scratch = std::path::PathBuf::from("/tmp/repo/.statecraft-ci-build");
        let repo = std::path::PathBuf::from("/tmp/repo");
        // Virtual module: untouched.
        assert_eq!(
            resolve_engine_import_spec(&scratch, &repo, "virtual:stylex.css"),
            "virtual:stylex.css"
        );
        // Bare specifier (Panda's pre-generated output, package
        // re-export, etc.): untouched.
        assert_eq!(
            resolve_engine_import_spec(&scratch, &repo, "styled-system/styles.css"),
            "styled-system/styles.css"
        );
    }

    #[test]
    fn resolve_engine_import_spec_rewrites_repo_relative_path_to_scratch_relative() {
        let scratch = std::path::PathBuf::from("/tmp/repo/.statecraft-ci-build");
        let repo = std::path::PathBuf::from("/tmp/repo");
        // The user writes a repo-relative path in their statecraft.yaml.
        // From the scratch dir's vantage, that becomes `../<path>`.
        assert_eq!(
            resolve_engine_import_spec(&scratch, &repo, "./src/styles/index.css"),
            "../src/styles/index.css"
        );
    }



    // ---- issue #293: the specifier scanner mis-paired quotes ----------------
    //
    // The load-bearing test in this group is the last one. A tokeniser that
    // fixes the apostrophe case but changes the output for an ordinary module
    // is a regression wearing a fix's clothes.

    fn rewrite(source: &str) -> String {
        let scratch = std::path::PathBuf::from("/tmp/repo/.statecraft-ci-build");
        let repo = std::path::PathBuf::from("/tmp/repo");
        rewrite_relative_specifiers(source, &scratch, &repo)
    }

    #[test]
    fn an_apostrophe_in_a_line_comment_no_longer_eats_the_next_specifier() {
        // Issue #293's reproduction. Before the shared lexer, the comment's
        // apostrophe opened a literal that ran to the opening quote of the
        // import below, so the specifier was never seen and landed in the
        // scratch unrewritten.
        let out = rewrite(
            "// Vite's resolver needs this\nimport { a } from './src/components/Alert/index.ts';",
        );
        assert!(
            out.contains("'../src/components/Alert/index.ts'"),
            "specifier not rewritten: {out}"
        );
        assert!(out.contains("// Vite's resolver needs this"), "comment altered: {out}");
    }

    #[test]
    fn an_apostrophe_in_a_block_comment_no_longer_eats_the_next_specifier() {
        let out = rewrite("/* the repo's own config */\nimport a from './a.ts';");
        assert!(out.contains("'../a.ts'"), "{out}");
        assert!(out.contains("/* the repo's own config */"), "{out}");
    }

    #[test]
    fn an_escaped_quote_does_not_end_its_literal() {
        let out = rewrite(r#"const s = 'don\'t'; import a from './a.ts';"#);
        assert!(out.contains(r"'don\'t'"), "literal mangled: {out}");
        assert!(out.contains("'../a.ts'"), "{out}");
    }

    #[test]
    fn a_relative_specifier_in_a_template_literal_is_rewritten() {
        let out = rewrite("const m = await import(`./a.ts`);");
        assert!(out.contains("`../a.ts`"), "{out}");
    }

    #[test]
    fn an_interpolated_template_literal_is_left_alone() {
        // A path computed at runtime is not ours to re-root: only one of its
        // segments is known here, and the rest is whatever `lang` holds.
        let src = "const m = await import(`./locales/${lang}.json`);";
        assert_eq!(rewrite(src), src);
    }

    #[test]
    fn a_relative_path_written_in_prose_is_not_rewritten() {
        // A comment is the author's words, not a specifier.
        let src = "// see ./src/styles for the tokens\nconst x = 1;\n";
        assert_eq!(rewrite(src), src);
    }

    #[test]
    fn an_ordinary_module_rewrites_exactly_as_it_did_before() {
        // The negative control for the whole change. Every shape the old
        // character scanner handled correctly must round-trip identically:
        // relative specifiers rewritten, bare and virtual ones untouched,
        // non-specifier strings untouched, and every byte of code preserved.
        let src = concat!(
            "import React from 'react';\n",
            "import { Button } from '@scope/pkg';\n",
            "import './src/styles/globals.css';\n",
            "import tokens from \"../tokens/index.ts\";\n",
            "import 'virtual:uno.css';\n",
            "export default function Frame({ children }) {\n",
            "  const cls = 'wrapper';\n",
            "  return <div className={cls} data-x=\"./not-a-specifier\">{children}</div>;\n",
            "}\n",
        );
        let out = rewrite(src);
        assert!(out.contains("'react'"), "{out}");
        assert!(out.contains("'@scope/pkg'"), "{out}");
        assert!(out.contains("'virtual:uno.css'"), "{out}");
        assert!(out.contains("'../src/styles/globals.css'"), "{out}");
        assert!(out.contains("\"../../tokens/index.ts\""), "{out}");
        assert!(out.contains("'wrapper'"), "{out}");
        // A relative-looking string that is not a specifier is rewritten too.
        // That was true of the old scanner and is out of scope to change here:
        // telling one from the other needs a parser, and no real manifest has
        // ever carried the shape.
        assert!(out.contains("data-x="), "{out}");
        assert_eq!(out.matches('\n').count(), src.matches('\n').count());
    }

    /// Every inline source block in every real manifest on disk, rewritten.
    ///
    /// The invariant is decisive and needs no threshold: the scratch is a
    /// subdirectory of the repo, so a repo-relative `./a` becomes `../a` and a
    /// `../a` becomes `../../a`. After a correct pass, **no string literal
    /// begins with `./`**. An interpolated template literal is exempt: its path
    /// is computed at runtime and is deliberately not rewritten.
    ///
    /// **This is a regression guard, not a positive control, and it was checked
    /// rather than assumed.** Run against the pre-#293 character scanner it
    /// still passes, because every corpus manifest is a manifest that *builds*
    /// — their authors had already moved the offending comments out of the
    /// source blocks and into the surrounding YAML, which is where frappe-ui's
    /// apostrophes sit today. The positive control is the four unit tests above
    /// (`an_apostrophe_in_a_line_comment_…` and its siblings), which fail on the
    /// old scanner and pass on this one; `an_ordinary_module_rewrites_exactly_
    /// as_it_did_before` passes on both, which is its job. What this test adds
    /// is scale: 40-odd blocks and 100-odd specifiers that must keep rewriting
    /// after any future change to the walk.
    #[test]
    fn every_inline_source_block_in_the_corpus_is_fully_rewritten() {
        let corpus = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/manifest_corpus");
        let Ok(entries) = std::fs::read_dir(&corpus) else {
            return; // fixtures not vendored in this checkout
        };
        let scratch = std::path::PathBuf::from("/tmp/repo/.statecraft-ci-build");
        let repo = std::path::PathBuf::from("/tmp/repo");
        let mut blocks = 0usize;
        let mut specifiers = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("yaml") {
                continue;
            }
            let doc: serde_yaml::Value =
                serde_yaml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let mut sources: Vec<(&str, String)> = Vec::new();
            if let Some(build) = doc.get("build") {
                for key in ["entrySource", "frameSource", "frameInstallSource", "pluginsSource"] {
                    if let Some(src) = build.get(key).and_then(|v| v.as_str()) {
                        sources.push((key, src.to_string()));
                    }
                }
            }
            if let Some(aliases) = doc.get("aliases").and_then(|v| v.as_sequence()) {
                for a in aliases {
                    if let Some(src) = a.get("source").and_then(|v| v.as_str()) {
                        sources.push(("aliases[].source", src.to_string()));
                    }
                }
            }
            for (key, src) in sources {
                blocks += 1;
                specifiers += js_lex::scan(&src)
                    .into_iter()
                    .filter(|sp| sp.is_literal())
                    .filter(|sp| {
                        let t = sp.inner(&src);
                        t.starts_with("./") || t.starts_with("../")
                    })
                    .count();
                let out = rewrite_relative_specifiers(&src, &scratch, &repo);
                for sp in js_lex::scan(&out) {
                    let js_lex::SpanKind::Literal(q) = sp.kind else { continue };
                    let text = sp.inner(&out);
                    if q == '`' && text.contains("${") {
                        continue;
                    }
                    assert!(
                        !text.starts_with("./"),
                        "{}: {key} left `{text}` unrewritten",
                        path.file_name().unwrap().to_string_lossy(),
                    );
                }
            }
        }
        // Guard against a vacuous pass: the corpus must actually carry inline
        // source with relative specifiers in it.
        assert!(blocks >= 20, "expected inline source blocks, got {blocks}");
        assert!(specifiers >= 30, "expected relative specifiers, got {specifiers}");
    }

    // ---- issue #296: the v3 globals inliner pasted verbatim ----------------

    fn rebase(css: &str) -> String {
        // A real shape: the globals file sits two levels into the repo, the
        // scratch is a sibling of the repo root.
        let css_path = std::path::PathBuf::from("/tmp/repo/packages/shared/src/style.css");
        let scratch = std::path::PathBuf::from("/tmp/repo/.statecraft-ci-build");
        rebase_css_relative_urls(css, &css_path, &scratch)
    }

    #[test]
    fn a_relative_import_is_rerooted_at_the_scratch() {
        // Issue #296's flagship: frappe-ui's `src/style.css` opens with this
        // line, and unrebased it resolved to nothing while the build stayed
        // green. The only signal was `font_family_not_bundled` afterwards.
        assert_eq!(
            rebase("@import './fonts/Inter/inter.css';"),
            "@import '../packages/shared/src/fonts/Inter/inter.css';"
        );
    }

    #[test]
    fn a_relative_url_is_rerooted_including_a_font_face_src() {
        assert_eq!(
            rebase("@font-face { src: url('./fonts/x.woff2') format('woff2'); }"),
            "@font-face { src: url('../packages/shared/src/fonts/x.woff2') format('woff2'); }"
        );
        // Unquoted, and with no `./` prefix. `url()` has no bare-specifier
        // concept, so `fonts/x.png` can only mean a path relative to the
        // stylesheet. A bare `@import` is the opposite case — see the negative
        // control below.
        assert_eq!(
            rebase("a { background: url(fonts/x.png); }"),
            "a { background: url(../packages/shared/src/fonts/x.png); }"
        );
        // A parent-relative path walks one more level out.
        assert_eq!(
            rebase("a { background: url(\"../img/y.svg\"); }"),
            "a { background: url(\"../packages/shared/img/y.svg\"); }"
        );
    }

    #[test]
    fn a_paren_inside_a_quoted_url_does_not_end_the_value() {
        // `url("img/a(1).png")` is legal CSS. Ending the value at the first
        // `)` captured `"img/a(1`, which then failed the closing-quote test in
        // `rebase_one_css_reference` and emitted a mangled unquoted path.
        assert_eq!(
            rebase("a { background: url(\"img/a(1).png\"); }"),
            "a { background: url(\"../packages/shared/src/img/a(1).png\"); }"
        );
        // The same shape a design system reaches for far more often: an
        // unencoded inline SVG, which is full of parens. It resolves without
        // us, so the only requirement is that it comes back untouched.
        let svg = "a { mask-image: url(\"data:image/svg+xml,<svg><path d='M0 0 L(1)'/></svg>\"); }";
        assert_eq!(rebase(svg), svg);
        // An escaped quote does not close the value, so a `)` after it does
        // not end the reference and nothing following is lost.
        let escaped = "a { background: url(\"https://cdn.example.com/a\\\")b.png\"); }\n.b { padding: 8px; }\n";
        assert_eq!(rebase(escaped), escaped);
    }

    #[test]
    fn an_import_written_as_a_url_is_rebased_by_the_url_scan() {
        assert_eq!(
            rebase("@import url('./theme.css');"),
            "@import url('../packages/shared/src/theme.css');"
        );
    }

    #[test]
    fn nothing_that_already_resolves_is_touched() {
        // The negative control. Each of these is unambiguous without our help,
        // and rewriting any of them would break a file that works today.
        for css in [
            "@import 'tailwindcss/base';",
            "@import \"@scope/pkg/dist/theme.css\";",
            "@import 'https://fonts.googleapis.com/css2?family=Inter';",
            "a { background: url(/assets/logo.svg); }",
            "a { background: url(//cdn.example.com/x.png); }",
            "a { background: url(data:image/svg+xml;base64,AAAA); }",
            "a { mask: url(#clip); }",
            "a { filter: blur(4px); }",
            ":root { --x: 1px; }\n.b { padding: 8px; }\n",
        ] {
            assert_eq!(rebase(css), css, "rewrote a reference that already resolved");
        }
    }

    #[test]
    fn several_references_in_one_file_are_all_rebased() {
        let out = rebase(concat!(
            "@import './a.css';\n",
            "@import 'tailwindcss/base';\n",
            "@font-face { font-family: 'I'; src: url('./f/i.woff2'); }\n",
            ".x { background: url(./img/x.png), url(/abs/y.png); }\n",
        ));
        assert!(out.contains("'../packages/shared/src/a.css'"), "{out}");
        assert!(out.contains("'tailwindcss/base'"), "{out}");
        assert!(out.contains("url('../packages/shared/src/f/i.woff2')"), "{out}");
        assert!(out.contains("url(../packages/shared/src/img/x.png)"), "{out}");
        assert!(out.contains("url(/abs/y.png)"), "{out}");
        // The font-family literal is not a path and must survive untouched.
        assert!(out.contains("font-family: 'I'"), "{out}");
    }

    #[test]
    fn the_v3_arm_rebases_and_the_v4_arm_still_imports_by_absolute_path() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        let scratch = repo.join(".statecraft-ci-build");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        let globals = repo.join("src/globals.css");
        std::fs::write(&globals, "@import './tokens.css';\n").unwrap();

        let v3 = synthesise_index_css_inner(
            repo,
            &scratch,
            std::slice::from_ref(&globals),
            &[],
            TailwindMode::V3,
        );
        assert!(v3.contains("@tailwind base;"), "{v3}");
        assert!(v3.contains("@import '../src/tokens.css';"), "{v3}");

        // v4 never had the bug and must keep its own answer to it: an absolute
        // `@import` rather than an inline paste.
        let v4 = synthesise_index_css_inner(
            repo,
            &scratch,
            std::slice::from_ref(&globals),
            &[],
            TailwindMode::V4,
        );
        assert!(!v4.contains("@import '../src/tokens.css';"), "{v4}");
        assert!(v4.contains(&format!("@import \"{}\";", globals.display())), "{v4}");

        // The no-Tailwind arm inlines too, so it gets the same treatment.
        let none = synthesise_index_css_inner(
            repo,
            &scratch,
            std::slice::from_ref(&globals),
            &[],
            TailwindMode::None,
        );
        assert!(none.contains("@import '../src/tokens.css';"), "{none}");
    }

    fn git_init(dir: &Path) -> bool {
        let ok = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(args)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        };
        ok(&["init", "-q"])
            && ok(&["config", "user.email", "t@t"])
            && ok(&["config", "user.name", "t"])
    }

    #[test]
    fn the_repo_write_probe_names_what_the_install_wrote() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        std::fs::write(repo.join("package.json"), "{}\n").unwrap();
        std::fs::write(repo.join(".gitignore"), "node_modules/\n").unwrap();
        if !git_init(repo) {
            return; // no git on this machine
        }
        for args in [&["add", "-A"][..], &["commit", "-qm", "x"][..]] {
            let _ = std::process::Command::new("git").arg("-C").arg(repo).args(args).output();
        }

        let probe = RepoWriteProbe::capture(repo);
        // What Berry did to frappe-ui and palette, in miniature.
        std::fs::write(repo.join("package.json"), "{ \"bin\": {} }\n").unwrap();
        std::fs::write(repo.join(".yarnrc.yml"), "y\n").unwrap();
        // …plus the thing an install is supposed to write, which must not be
        // reported even though this repo would otherwise show it.
        std::fs::create_dir_all(repo.join("node_modules/x")).unwrap();
        std::fs::write(repo.join("node_modules/x/index.js"), "").unwrap();

        let changed = probe.newly_dirty();
        assert!(changed.iter().any(|p| p == "package.json"), "{changed:?}");
        assert!(changed.iter().any(|p| p.starts_with(".yarnrc.yml")), "{changed:?}");
        assert!(
            !changed.iter().any(|p| p.starts_with("node_modules")),
            "reported the install doing its job: {changed:?}"
        );
        assert!(repo_write_warning(&probe).is_some());
    }

    #[test]
    fn a_build_that_writes_into_the_repo_names_the_files_and_the_field() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::write(repo.join("src/components.d.ts"), "export {}\n").unwrap();
        if !git_init(repo) {
            return; // no git on this machine
        }
        for args in [&["add", "-A"][..], &["commit", "-qm", "x"][..]] {
            let _ = std::process::Command::new("git").arg("-C").arg(repo).args(args).output();
        }
        let probe = RepoWriteProbe::capture(repo);
        assert!(build_repo_write_warning(&probe, &[]).is_none());
        // A plugin rewrites a generated file and adds a new one.
        std::fs::write(repo.join("src/components.d.ts"), "export { A }\n").unwrap();
        std::fs::write(repo.join("src/Button.module.scss.d.ts"), "export {}\n").unwrap();
        let w = build_repo_write_warning(&probe, &[]).expect("a warning");
        assert_eq!(w.code, "repo_modified_by_build");
        assert!(w.message.contains("src/components.d.ts"), "{}", w.message);
        assert!(w.message.contains("src/Button.module.scss.d.ts"), "{}", w.message);
        assert!(w.message.contains("build.pluginFilter.exclude"), "{}", w.message);
    }

    #[test]
    fn a_build_that_writes_an_ignored_file_names_it_and_the_plugins() {
        // Vben: the playground's `vite:archiver` plugin wrote
        // `playground/dist.zip`, which git ignores.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        std::fs::create_dir_all(repo.join("playground/dist")).unwrap();
        std::fs::create_dir_all(repo.join("packages/ui")).unwrap();
        std::fs::write(repo.join(".gitignore"), "*.zip\ndist/\nnode_modules/\n").unwrap();
        std::fs::write(repo.join("playground/dist/tokens.css"), "a\n").unwrap();
        if !git_init(repo) {
            return; // no git on this machine
        }
        for args in [&["add", "-A"][..], &["commit", "-qm", "x"][..]] {
            let _ = std::process::Command::new("git").arg("-C").arg(repo).args(args).output();
        }
        // The probe runs from the folder that holds statecraft.yaml.
        let probe = RepoWriteProbe::capture(&repo.join("packages/ui"));
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(repo.join("playground/dist.zip"), "zip").unwrap();
        std::fs::write(repo.join("playground/dist/tokens.css"), "b\n").unwrap();
        // Writes that belong to the install or to Statecraft are not reported.
        std::fs::create_dir_all(repo.join("node_modules/.vite")).unwrap();
        std::fs::write(repo.join("node_modules/.vite/x.json"), "{}").unwrap();
        std::fs::create_dir_all(repo.join("packages/ui/.statecraft-ci-build/ui/dist")).unwrap();
        std::fs::write(repo.join("packages/ui/.statecraft-ci-build/ui/dist/bundle.js"), "").unwrap();

        let plugins = vec!["vite:archiver".to_string(), "vue".to_string()];
        let w = build_repo_write_warning(&probe, &plugins).expect("a warning");
        assert!(w.message.contains("playground/dist.zip"), "{}", w.message);
        assert!(w.message.contains("playground/dist/tokens.css"), "{}", w.message);
        assert!(w.message.contains("vite:archiver, vue"), "{}", w.message);
        assert!(w.message.contains("build.pluginFilter.exclude"), "{}", w.message);
        assert!(!w.message.contains("node_modules"), "{}", w.message);
        assert!(!w.message.contains(".statecraft-ci-build"), "{}", w.message);
        assert!(!w.message.contains(".gitignore"), "{}", w.message);
    }

    #[test]
    fn the_repo_write_probe_is_silent_when_nothing_changed() {
        // The negative control, and the one that matters: this runs on every
        // build of every repo, so a false positive is a warning every author
        // learns to ignore.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        std::fs::write(repo.join("package.json"), "{}\n").unwrap();
        if !git_init(repo) {
            return;
        }
        for args in [&["add", "-A"][..], &["commit", "-qm", "x"][..]] {
            let _ = std::process::Command::new("git").arg("-C").arg(repo).args(args).output();
        }
        let probe = RepoWriteProbe::capture(repo);
        assert!(probe.newly_dirty().is_empty());
        assert!(repo_write_warning(&probe).is_none());
    }

    #[test]
    fn the_repo_write_probe_stays_quiet_outside_a_git_checkout() {
        let tmp = tempfile::tempdir().unwrap();
        let probe = RepoWriteProbe::capture(tmp.path());
        std::fs::write(tmp.path().join("new.txt"), "x").unwrap();
        assert!(probe.newly_dirty().is_empty());
        assert!(repo_write_warning(&probe).is_none());
    }

    #[test]
    fn a_dirty_file_from_before_the_install_is_not_blamed_on_it() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        if !git_init(repo) {
            return;
        }
        for args in [&["add", "-A"][..], &["commit", "-qm", "x"][..]] {
            let _ = std::process::Command::new("git").arg("-C").arg(repo).args(args).output();
        }
        // The author's own uncommitted edit, present before we did anything.
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();
        let probe = RepoWriteProbe::capture(repo);
        assert!(probe.newly_dirty().is_empty(), "blamed the author's own edit");
    }

    // ---- issue #302: a CSS-only import dropped by `sideEffects` ------------

    #[test]
    fn a_binding_import_is_not_a_side_effect_import() {
        // A specifier with a binding is referenced by something, so it is never
        // dropped — and a CSS-module's class names are hashed, so its
        // declarations would not match the output anyway.
        for src in [
            "import styles from './a.css';",
            "import s from './a.module.css';",
            "import './a.module.css';",
            "import './a.ts';",
            "import 'some-package/dist/x.css';",
            "const x = await import('./a.css');",
        ] {
            assert!(side_effect_css_specifiers(src).is_empty(), "matched: {src}");
        }
    }

    #[test]
    fn a_comment_does_not_hide_or_invent_an_import() {
        let src = "// import './commented.css';\nimport './real.css';\n";
        assert_eq!(side_effect_css_specifiers(src), vec!["./real.css".to_string()]);
    }

    #[test]
    fn side_effects_false_permits_dropping_and_a_js_glob_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let write = |v: &str| std::fs::write(dir.path().join("package.json"), v).unwrap();

        write(r#"{"sideEffects": false}"#);
        assert!(package_permits_dropping(dir.path()));

        // `mondaycom/vibe`: the list is accurate about its stylesheets and
        // still wrong, because the module that was dropped is a `.ts` file
        // whose only statement is a CSS import.
        write(r#"{"sideEffects": ["*.scss", "*.css"]}"#);
        assert!(package_permits_dropping(dir.path()));

        // A list naming JS/TS makes no such promise.
        write(r#"{"sideEffects": ["*.css", "**/*.ts"]}"#);
        assert!(!package_permits_dropping(dir.path()));

        // Absent, or `true`: no claim at all.
        write(r#"{"name": "x"}"#);
        assert!(!package_permits_dropping(dir.path()));
        write(r#"{"sideEffects": true}"#);
        assert!(!package_permits_dropping(dir.path()));
    }

    #[test]
    fn the_entry_package_is_the_one_the_entry_lives_in() {
        // The restriction that makes this check shippable: scanning every
        // tree-shaking package in a monorepo fires on five healthy bundles for
        // every broken one, because a monorepo is full of stylesheets our
        // bundle legitimately never pulls in.
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        std::fs::create_dir_all(repo.join("packages/ui/src")).unwrap();
        std::fs::create_dir_all(repo.join("packages/other")).unwrap();
        std::fs::write(repo.join("package.json"), "{}").unwrap();
        std::fs::write(repo.join("packages/ui/package.json"), "{}").unwrap();
        std::fs::write(repo.join("packages/other/package.json"), "{}").unwrap();

        // Inline entry: every `from './…'` target's package counts.
        let pkgs = entry_packages(repo, Path::new("unused"), Some("export * from './packages/ui/index';"));
        assert_eq!(pkgs.len(), 1);
        assert!(pkgs[0].ends_with("packages/ui"), "{pkgs:?}");

        // Path entry: the package the file lives in.
        let pkgs = entry_packages(repo, &repo.join("packages/ui/src/index.ts"), None);
        assert_eq!(pkgs.len(), 1);
        assert!(pkgs[0].ends_with("packages/ui"), "{pkgs:?}");

        // A bare package specifier names no package of ours.
        assert!(entry_packages(repo, Path::new("unused"), Some("export * from 'react';")).is_empty());
    }

    #[test]
    fn a_stylesheet_that_reached_the_output_is_not_reported() {
        // The negative control. A sheet that is included contributes every one
        // of its declarations, which is why the rule is "not all present"
        // rather than a tuned percentage.
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        std::fs::create_dir_all(repo.join("packages/ui/styles")).unwrap();
        std::fs::write(repo.join("packages/ui/package.json"), r#"{"sideEffects": false}"#).unwrap();
        std::fs::write(
            repo.join("packages/ui/styles/base.css"),
            "*{box-sizing:inherit}\nhtml{overflow-x:hidden;color:red}\n",
        )
        .unwrap();
        std::fs::write(repo.join("packages/ui/index.ts"), "import './styles/base.css';\n").unwrap();
        let entry = "export * from './packages/ui/index';";

        let included = b"*{box-sizing:inherit}html{overflow-x:hidden;color:red}.btn{padding:8px}";
        assert!(
            scan_dropped_css_imports(included, repo, Path::new("x"), Some(entry)).is_none(),
            "reported a stylesheet that is present"
        );

        // Dropped: the survivors are declarations other rules happen to share,
        // which is exactly why "none present" never fired on the real bundle.
        let dropped = b".btn{color:red;padding:8px}";
        let w = scan_dropped_css_imports(dropped, repo, Path::new("x"), Some(entry))
            .expect("a dropped stylesheet must be reported");
        assert_eq!(w.code, "css_import_dropped");
        assert!(w.message.contains("base.css"), "{}", w.message);
        assert!(w.message.contains("entrySource"), "{}", w.message);
    }

    #[test]
    fn a_package_making_no_side_effects_claim_is_never_reported() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        std::fs::create_dir_all(repo.join("packages/ui/styles")).unwrap();
        std::fs::write(repo.join("packages/ui/package.json"), r#"{"name":"ui"}"#).unwrap();
        std::fs::write(
            repo.join("packages/ui/styles/base.css"),
            "*{box-sizing:inherit}html{overflow-x:hidden;color:blue}",
        )
        .unwrap();
        std::fs::write(repo.join("packages/ui/index.ts"), "import './styles/base.css';\n").unwrap();
        assert!(scan_dropped_css_imports(
            b".btn{padding:8px}",
            repo,
            Path::new("x"),
            Some("export * from './packages/ui/index';"),
        )
        .is_none());
    }

    #[test]
    fn a_side_effect_css_import_is_recognised() {
        // circuit-ui's barrel, verbatim.
        let src = " */\n// styles\nimport './styles/base.css';\n\nexport { utilClasses } from './styles/utility.js';\n";
        assert_eq!(side_effect_css_specifiers(src), vec!["./styles/base.css".to_string()]);
    }

    #[test]
    fn scratch_nests_under_install_cwd_when_below_repo_root() {
        // The synthesised modules' bare imports walk up from the scratch, so
        // nesting is what lets `frameInstallSource` reach
        // `<install_cwd>/node_modules`.
        let repo = Path::new("/repo");
        let s = scratch_dir_for(repo, Some("client"), "acme", LIVE_SCRATCH_DIR);
        assert_eq!(s, Path::new("/repo/client/.statecraft-live-build/acme"));
        // Deeper, and with a trailing form the manifest might carry.
        let s = scratch_dir_for(repo, Some("./apps/web-antd"), "acme", CI_SCRATCH_DIR);
        assert_eq!(s, Path::new("/repo/apps/web-antd/.statecraft-ci-build/acme"));
    }

    #[test]
    fn scratch_stays_at_repo_root_when_install_cwd_is_repo_root() {
        // The no-migration guarantee: every repo that builds today keeps its
        // warm scratch, its node_modules and its toolchain marker.
        let repo = Path::new("/repo");
        let expected = Path::new("/repo/.statecraft-live-build/acme");
        assert_eq!(scratch_dir_for(repo, None, "acme", LIVE_SCRATCH_DIR), expected);
        assert_eq!(scratch_dir_for(repo, Some("."), "acme", LIVE_SCRATCH_DIR), expected);
        assert_eq!(scratch_dir_for(repo, Some("./"), "acme", LIVE_SCRATCH_DIR), expected);
    }

    #[test]
    fn scratch_falls_back_to_repo_root_when_install_cwd_escapes() {
        // `installCwd: ..` is a legitimate monorepo shape (a subpackage
        // manifest reaching the workspace root) and works today. Vite's `root`
        // is the repo root, which @vanilla-extract depends on (issue #43), so a
        // scratch outside it would reintroduce the `/@fs/` bug. Degrade rather
        // than error.
        let repo = Path::new("/repo/packages/ui");
        assert_eq!(
            scratch_dir_for(repo, Some(".."), "acme", LIVE_SCRATCH_DIR),
            Path::new("/repo/packages/ui/.statecraft-live-build/acme")
        );
        assert_eq!(
            scratch_dir_for(repo, Some("../../elsewhere"), "acme", LIVE_SCRATCH_DIR),
            Path::new("/repo/packages/ui/.statecraft-live-build/acme")
        );
    }

    #[test]
    fn scratch_path_is_lexical_not_canonical() {
        // Containment is decided without canonicalising. macOS canonicalises a
        // tempdir's `/var/...` to `/private/var/...`, so canonicalising here
        // would make a properly nested dir read as "not contained" and every
        // tempdir test would take the fallback path for the wrong reason.
        // Building the path from the canonical form would also put the scratch
        // outside Vite's `root`.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        std::fs::create_dir_all(repo.join("client")).unwrap();
        let s = scratch_dir_for(repo, Some("client"), "acme", LIVE_SCRATCH_DIR);
        assert!(s.starts_with(repo), "scratch {s:?} must stay under the repo root as held");
        assert_eq!(s, repo.join("client").join(LIVE_SCRATCH_DIR).join("acme"));
    }

    #[cfg(unix)]
    #[test]
    fn real_path_resolves_a_symlinked_folder_even_below_a_missing_part() {
        // `/tmp` on macOS is a symlink to `/private/tmp`. The scratch may not
        // exist yet, so the part that does exist is resolved.
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        std::fs::create_dir_all(real.join("src")).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let real = real.canonicalize().unwrap();
        assert_eq!(real_path(&link), real);
        assert_eq!(real_path(&link.join("src")), real.join("src"));
        assert_eq!(
            real_path(&link.join(".statecraft-live-build/acme")),
            real.join(".statecraft-live-build/acme")
        );
        // The scratch and the entry now share a prefix, so the import
        // climbs only out of the scratch.
        assert_eq!(
            pathdiff_from(&real_path(&link.join(".statecraft-live-build/acme")), &real.join("src/index.ts")),
            PathBuf::from("../../src/index.ts")
        );
    }

    #[test]
    fn ensure_local_scratch_dir_seeds_gitignore_beside_scratch() {
        // The `.gitignore` parent used to come from the LIVE_SCRATCH_DIR
        // constant joined onto the repo root, so `.statecraft-ci-build/` was
        // never gitignored at all: the write went to a sibling directory and
        // the error was swallowed. Assert both bases, and a nested one.
        let tmp = tempfile::tempdir().unwrap();
        for base in [LIVE_SCRATCH_DIR, CI_SCRATCH_DIR] {
            let scratch = tmp.path().join(base).join("acme");
            ensure_local_scratch_dir(&scratch).unwrap();
            let gi = tmp.path().join(base).join(".gitignore");
            assert!(gi.exists(), "{base}: expected a .gitignore beside the scratch");
            assert_eq!(std::fs::read_to_string(&gi).unwrap(), "*\n");
        }
        let nested = tmp.path().join("client").join(LIVE_SCRATCH_DIR).join("acme");
        ensure_local_scratch_dir(&nested).unwrap();
        assert!(tmp.path().join("client").join(LIVE_SCRATCH_DIR).join(".gitignore").exists());

        // Slugless `--build-only` runs pass `slug = ""`; `scratch_dir_for` still
        // nests under `_build` so `.gitignore` lands in `.statecraft-ci-build/`
        // and never in the package folder itself.
        let slugless = scratch_dir_for(tmp.path(), None, "", CI_SCRATCH_DIR);
        assert_eq!(slugless, tmp.path().join(CI_SCRATCH_DIR).join("_build"));
        let pkg = tmp.path().join("subpkg");
        std::fs::create_dir_all(&pkg).unwrap();
        let pkg_scratch = scratch_dir_for(&pkg, None, "", CI_SCRATCH_DIR);
        ensure_local_scratch_dir(&pkg_scratch).unwrap();
        assert!(!pkg.join(".gitignore").exists(), "must never gitignore the user's package folder");
        assert_eq!(std::fs::read_to_string(pkg.join(CI_SCRATCH_DIR).join(".gitignore")).unwrap(), "*\n");

        // An explicit `--scratch-dir` outside `.statecraft-*-build` never writes
        // a `.gitignore` into its parent folder.
        let custom_parent = tmp.path().join("custom-parent");
        ensure_local_scratch_dir(&custom_parent.join("out")).unwrap();
        assert!(!custom_parent.join(".gitignore").exists());
    }

    #[test]
    fn orphaned_root_scratch_is_removed_only_when_it_is_ours() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let nested = repo.join("client").join(LIVE_SCRATCH_DIR).join("acme");
        let legacy = repo.join(LIVE_SCRATCH_DIR).join("acme");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&legacy).unwrap();

        // No toolchain marker: not provably ours, so leave it alone.
        remove_orphaned_root_scratch(repo, &nested);
        assert!(legacy.exists(), "a directory without our marker must survive");

        // With the marker, it is ours and it is orphaned.
        std::fs::write(legacy.join(".toolchain-pkg-json.cache"), "{}").unwrap();
        remove_orphaned_root_scratch(repo, &nested);
        assert!(!legacy.exists(), "an orphaned scratch of ours should be removed");

        // A scratch that never moved must never delete itself.
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join(".toolchain-pkg-json.cache"), "{}").unwrap();
        remove_orphaned_root_scratch(repo, &legacy);
        assert!(legacy.exists(), "the active scratch must not be removed");
    }

    #[test]
    fn scratch_outside_the_repo_never_removes_anything_inside_it() {
        // `statecraft publish --scratch-dir` puts the scratch in a folder
        // Statecraft owns. A same-named folder in the user's repo is theirs.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let outside = tmp.path().join("ds-build").join("scratch");
        let lookalike = repo.join("ds-build").join("scratch");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&lookalike).unwrap();
        std::fs::write(lookalike.join(".toolchain-pkg-json.cache"), "{}").unwrap();
        remove_orphaned_root_scratch(&repo, &outside);
        assert!(lookalike.exists(), "a folder in the user's repo must survive");
    }

    #[test]
    fn nested_scratch_entry_rewrites_relative_specifiers_deeper() {
        // Nesting changes no import specifier, only the number of `..`
        // components in the paths `pathdiff_from` already computes, so moving
        // the whole scratch is safe where moving individual files would not
        // have been.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().to_path_buf();
        let scratch = repo.join("client").join(LIVE_SCRATCH_DIR).join("acme");
        std::fs::create_dir_all(&scratch).unwrap();
        let out = synthesise_local_entry(
            &scratch,
            &repo,
            &repo.join("client/src/index.ts"),
            None,
            None,
            None,
            None,
            None,
            Some("import './client/src/theme.css';\nexport default (app) => app;"),
            Framework::Vue,
            &[],
            None,
        )
        .unwrap();
        assert!(
            out.contains("export { default as installFrame } from './import-frame-install.ts';"),
            "{out}"
        );
        let nested_written = std::fs::read_to_string(scratch.join("import-frame-install.ts")).unwrap();
        // From `<repo>/client/.statecraft-live-build/acme/`, two levels up
        // lands on `<repo>/client`, so the `client` segment is consumed.
        assert!(
            nested_written.contains("../../src/theme.css"),
            "nested scratch, got:\n{nested_written}"
        );

        // Same source, old repo-root scratch: a different string resolving to
        // the same file. Nesting relies on that: the specifier is computed from
        // the scratch's own depth rather than hardcoded, so moving the scratch
        // cannot break an import.
        let root_scratch = repo.join(LIVE_SCRATCH_DIR).join("acme");
        std::fs::create_dir_all(&root_scratch).unwrap();
        synthesise_local_entry(
            &root_scratch,
            &repo,
            &repo.join("client/src/index.ts"),
            None,
            None,
            None,
            None,
            None,
            Some("import './client/src/theme.css';\nexport default (app) => app;"),
            Framework::Vue,
            &[],
            None,
        )
        .unwrap();
        let root_written =
            std::fs::read_to_string(root_scratch.join("import-frame-install.ts")).unwrap();
        assert!(
            root_written.contains("../../client/src/theme.css"),
            "repo-root scratch, got:\n{root_written}"
        );
        // ...and they denote the same file, which is what must hold.
        assert_eq!(
            normalise_join(&scratch, "../../src/theme.css"),
            normalise_join(&root_scratch, "../../client/src/theme.css"),
        );
    }

    #[test]
    fn vite_config_never_hardcodes_sourcemaps() {
        // Source maps exist for one caller, the DS-import render harness,
        // which needs them to name the module that threw (#257), and
        // `--emit-bundle` is the only thing that turns them on. If the config
        // ever asserted `sourcemap: true` outright, every published bundle
        // would start carrying `.map` files: `collect_bundle_assets` walks the
        // whole `dist/` tree, so each one uploads as a `bundleAsset`.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(
            config.contains("sourcemap: process.env.STATECRAFT_EMIT_SOURCEMAP === '1'"),
            "sourcemap must be gated on the env var run_vite_build sets, got:\n{config}"
        );
        assert!(!config.contains("sourcemap: true"), "{config}");
    }

    #[test]
    fn vite_config_always_collects_missing_exports() {
        // Unconditional: no aliases, no plugins. Rollup aborts on the first
        // missing named export, so without this a shim short by five names
        // costs five builds.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::React,
            "bundle-entry.tsx", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(config.contains("shimMissingExports: true"), "{config}");
        assert!(config.contains("scMissingExportGuard"), "{config}");
        assert!(config.contains("SC_MISSING_EXPORT"), "{config}");
        // The guard must run before vite's esbuild minifier (post bucket)
        // renames the literal it looks for, i.e. it goes in `plugins:`.
        let plugins_at = config.find("plugins: [").expect("plugins array");
        let guard_at = config.find("   scMissingExportGuard,").expect("guard entry");
        assert!(plugins_at < guard_at, "{config}");
    }

    /// Issue #261: an ambiguous star re-export is a rollup warning, and the
    /// name is gone from the bundle either way. Collected through the same
    /// `onLog` hook, with two differences that both matter.
    #[test]
    fn vite_config_collects_ambiguous_star_reexports() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(config.contains("SC_NAMESPACE_CONFLICT"), "{config}");
        // Both rollup codes: NAMESPACE_CONFLICT for internal sources,
        // AMBIGUOUS_EXTERNAL_NAMESPACES when they are external.
        assert!(config.contains("'NAMESPACE_CONFLICT'"), "{config}");
        assert!(config.contains("'AMBIGUOUS_EXTERNAL_NAMESPACES'"), "{config}");
        // 1. It must not swallow the log. Unlike the SHIMMED_EXPORT arm this
        //    one only observes, and rollup's own warning is still worth
        //    printing, so the arm has to fall through to `handler`.
        let conflict_at = config.find("SC_NAMESPACE_CONFLICT").expect("marker");
        let handler_at = config.find("handler(level, log);").expect("default handler");
        assert!(conflict_at < handler_at, "the conflict arm must fall through:\n{config}");
        // 2. Capped like every other marker, so a pathological build cannot
        //    flood the log we then have to parse.
        assert!(config.contains("scConflictCount < SC_MARKER_CAP"), "{config}");
    }

    #[test]
    fn vite_config_declares_externals_as_esm() {
        // Issue #262. @rollup/plugin-commonjs defaults `esmExternals` to false,
        // i.e. "every external is CommonJS", so a CJS dependency's
        // `require('vue')` is rendered `import require$$0 from "vue"`. Our vue
        // pin is a browser ESM build with no default export, so that bundle
        // cannot load at all. Asserted for both frameworks: the claim is about
        // our render environment (externals resolve through the importmap to
        // esm.sh ES modules), which does not branch on framework, and
        // `next/navigation` is the same shape on the React side.
        for framework in [Framework::Vue, Framework::React] {
            let config = synthesise_vite_config_with_peers(
                Path::new("/tmp/repo"), TailwindMode::None, &[], framework,
                "bundle-entry.tsx", Path::new("/tmp/repo/src/entry.ts"),
                &[], &[], &[], &[], &[], None, None, None, &Default::default(),
            );
            assert!(config.contains("esmExternals: true"), "{config}");
            // It is a `build.commonjsOptions` key, not a rollup one. Nested
            // under rollupOptions it would be silently ignored and the bundle
            // would go back to being unloadable with the build still green.
            // Anchored inside `build:` because `worker:` has a rollupOptions
            // of its own, earlier in the file.
            let build_at = config.find("build: {").expect("build block");
            let cjs_at = config[build_at..].find("commonjsOptions:").expect("commonjsOptions");
            let rollup_at = config[build_at..].find("rollupOptions: {").expect("rollupOptions");
            assert!(cjs_at < rollup_at, "commonjsOptions must sit in build:\n{config}");

            // Issue #286. `include` defaults to `[/node_modules/]`, and a
            // workspace symlink resolves to a real path under the repo, so a
            // mis-declared CJS sibling was parsed as ESM and produced zero
            // exports with no error anywhere. The repo root has to be in the
            // net, and `node_modules` has to stay in it.
            assert!(config.contains("include: [/node_modules/, new RegExp("), "{config}");
            assert!(config.contains(r#"new RegExp("^/tmp/repo/")"#), "{config}");
        }
    }

    /// The include regex is built from a literal path, so a checkout whose
    /// path carries regex or glob metacharacters must still match itself.
    /// A path like `/Users/x/Library/Application Support/(work)/repo` is
    /// ordinary, and an unescaped `(` there matches nothing — which is
    /// exactly the silent no-op #286 was about, reintroduced one level down.
    #[test]
    fn the_commonjs_include_escapes_a_metacharacter_path() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/re(po)+x/lib"), TailwindMode::None, &[], Framework::React,
            "bundle-entry.tsx", Path::new("/tmp/re(po)+x/lib/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(
            config.contains(r#"new RegExp("^/tmp/re\\(po\\)\\+x/lib/")"#),
            "{config}"
        );
    }

    #[test]
    fn vite_config_does_not_set_rollup_interop() {
        // `output.interop` has been tried twice as a fix for #262 and is a
        // no-op both times: rollup applies it only to cjs/amd/umd output, and
        // `build.lib.formats` is ['es']. Kept as a named negative test rather
        // than a silent deletion, so a third attempt fails here instead of
        // costing another build.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(!config.contains("interop:"), "{config}");
    }

    #[test]
    fn vite_config_on_log_delegates_unknown_codes() {
        // Vite promotes UNRESOLVED_IMPORT to a throw inside the default
        // handler. Swallowing it would turn a missing dependency into a
        // silently broken bundle.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(config.contains("handler(level, log);"), "{config}");
    }

    #[test]
    fn vite_config_alias_source_anchors_on_dirname() {
        // A Source alias is the only thing in the config resolved against the
        // scratch; a Path alias in the same list still anchors on repo_root.
        let aliases = vec![
            BundleAlias { name: "@".into(), target: AliasTarget::Path("src".into()), index: 0 },
            BundleAlias {
                name: "#imports".into(),
                target: AliasTarget::Source("export * from 'vue';".into()),
                index: 1,
            },
        ];
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &aliases, &[], &[], None, None, None, &Default::default(),
        );
        assert!(config.contains(r##""@": resolve("/tmp/repo", "src")"##), "{config}");
        assert!(
            config.contains(r##""#imports": resolve(__dirname, "statecraft.alias.imports.1.ts")"##),
            "{config}"
        );
    }

    #[test]
    fn tsconfig_paths_never_fails_the_build_on_a_broken_tsconfig() {
        // baserow's `server/tsconfig.json` extends a file Nuxt generates,
        // so on a fresh clone TSConfck threw EXTENDS_RESOLVE and took the
        // whole build with it, over a directory the design system does
        // not import.
        let scoped = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(scoped.contains("ignoreConfigErrors: true"), "{scoped}");
    }

    #[test]
    fn vue_builds_resolve_dot_vue_extensionless_react_builds_do_not() {
        // A Vue app may import `@/components/Foo` and expect `Foo.vue`;
        // Vite's default extension list has no `.vue`, so we add it last,
        // so a sibling `.js`/`.ts` still wins.
        let vue = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(vue.contains("extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.vue']"), "{vue}");
        let react = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::React,
            "bundle-entry.tsx", Path::new("/tmp/repo/src/entry.tsx"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(!react.contains("extensions:"), "{react}");
    }

    #[test]
    fn vite_config_alias_prefix_key_keeps_its_trailing_slash() {
        // `"@/": "./src"` is Vite's prefix form: the key is replaced by the
        // value textually, so the value must end in a separator. Without
        // this, `@/utils/x` resolved to `<root>/srcutils/x`.
        let aliases = vec![
            BundleAlias { name: "@/".into(), target: AliasTarget::Path("src".into()), index: 0 },
            BundleAlias { name: "@".into(), target: AliasTarget::Path("src".into()), index: 1 },
        ];
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &aliases, &[], &[], None, None, None, &Default::default(),
        );
        assert!(config.contains(r##""@/": resolve("/tmp/repo", "src") + '/'"##), "{config}");
        // The non-prefix key in the same list is untouched.
        assert!(config.contains(r##""@": resolve("/tmp/repo", "src"),"##), "{config}");
    }

    #[test]
    fn alias_scratch_filename_is_safe_and_unique() {
        let mk = |name: &str, index: usize| BundleAlias {
            name: name.into(),
            target: AliasTarget::Source("export {};".into()),
            index,
        };
        // Real alias names in the wild, none of them filename-safe.
        let names: Vec<String> = ["#imports", "@", "@scope/name", "#build/nuxt-icon-client-bundle"]
            .iter()
            .enumerate()
            .map(|(i, n)| mk(n, i).scratch_filename_if_inline().unwrap())
            .collect();
        for n in &names {
            assert!(!n.contains('/') && !n.contains('#') && !n.contains('@'), "{n}");
            assert!(n.ends_with(".ts"), "{n}");
        }
        // `@` and `#` both slug to nothing; the index keeps them distinct.
        let unique: std::collections::HashSet<_> = names.iter().collect();
        assert_eq!(unique.len(), names.len(), "{names:?}");
        // A path alias has no scratch file.
        assert!(BundleAlias { name: "@".into(), target: AliasTarget::Path("src".into()), index: 0 }
            .scratch_filename_if_inline()
            .is_none());
    }

    #[test]
    fn vue_vite_config_uses_plugin_vue_and_ts_entry() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::Vue,
            "bundle-entry.ts",
            Path::new("/tmp/repo/src/entry.ts"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("import vue from '@vitejs/plugin-vue'"));
        assert!(config.contains("vue()"));
        // Vue TSX components compile too. Ordered after `vue()`.
        assert!(config.contains("import vueJsx from '@vitejs/plugin-vue-jsx'"), "{config}");
        let vue_at = config.find("   vue(),").expect("vue plugin emitted");
        let jsx_at = config.find("vueJsx()").expect("vue-jsx plugin emitted");
        assert!(vue_at < jsx_at, "{config}");
        assert!(!config.contains("@vitejs/plugin-react"));
        assert!(!config.contains("babelrc: false"));
        assert!(config.contains("'bundle-entry.ts'"));
        // Vue baseline must be in the externals literal.
        assert!(config.contains("\"vue\""));
        assert!(!config.contains("\"react\""));
    }

    #[test]
    fn react_vite_config_keeps_existing_shape() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("import react from '@vitejs/plugin-react'"));
        assert!(config.contains("react({ babel: { babelrc: false, configFile: false } })"));
        assert!(!config.contains("@vitejs/plugin-vue"));
        assert!(config.contains("'bundle-entry.tsx'"));
        // React baseline is in the externals literal; Vue is not.
        assert!(config.contains("\"react\""));
        assert!(!config.contains("\"vue\""));
    }

    #[test]
    fn vite_config_spreads_extra_plugins_after_the_framework_plugin() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::Vue,
            "bundle-entry.ts",
            Path::new("/tmp/repo/src/entry.ts"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            Some("./statecraft.plugins.mjs"), &Default::default(),
        );
        assert!(
            config.contains("import statecraftExtraPlugins from \"./statecraft.plugins.mjs\""),
            "{config}"
        );
        // Position is the contract: Quasar's plugin exits the process if the
        // Vue plugin isn't already in the resolved list ahead of it.
        let vue_at = config.find("vue(),").expect("framework plugin emitted");
        let extra_at = config
            .find("...statecraftExtraPlugins")
            .expect("extra plugins spread emitted");
        assert!(vue_at < extra_at, "{config}");
    }

    #[test]
    fn vite_config_omits_extra_plugins_when_absent() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.ts"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(!config.contains("statecraftExtraPlugins"), "{config}");
    }

    #[test]
    fn a_skipped_public_dir_is_named_and_an_absent_one_is_silent() {
        // #259. The warning reports what the build left out, so it must fire
        // on a repo that has files there and stay quiet on one that doesn't,
        // including the empty-directory case, where there is nothing to tell
        // anyone about.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(
            scan_skipped_public_dir(root).is_none(),
            "no public/ at all must not warn"
        );

        fs::create_dir_all(root.join("public/icon")).unwrap();
        assert!(
            scan_skipped_public_dir(root).is_none(),
            "an empty public/ has nothing to report"
        );

        fs::write(root.join("public/logo.svg"), "<svg/>").unwrap();
        fs::write(root.join("public/icon/a.png"), vec![0u8; 2048]).unwrap();
        let w = scan_skipped_public_dir(root).expect("fires once there are files");
        assert_eq!(w.code, "public_dir_not_bundled");
        assert!(w.message.contains('2'), "expected a file count, got {}", w.message);
    }

    #[test]
    fn vite_config_does_not_copy_the_public_dir() {
        // #259. `root` is the user's repo, so the default `publicDir` is
        // `<repo>/public` and vite copies all of it into our dist/. That is
        // dead weight in every direction: `collect_bundle_assets` uploads it,
        // it counts against the size and asset caps, and it makes a
        // single-file design system look multi-asset. TeyvatGuide failed the
        // 40 MB cap at 106.4 MB with 646 kB of code.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(
            config.contains("copyPublicDir: false"),
            "expected the public dir not to be copied, got {config}"
        );
        // The public dir itself stays on, so a stylesheet can still import a
        // public file such as `@import url('/fonts/fonts.css')`.
        assert!(!config.contains("publicDir: false"), "publicDir must stay on, got {config}");
        // The pipeline's own emitted assets are a different thing and must
        // still land under assets/; this switch does not stop code-splitting.
        assert!(
            config.contains("chunkFileNames: 'assets/[name]-[hash].js'"),
            "publicDir must not affect emitted chunks, got {config}"
        );
    }

    #[test]
    fn vite_config_enables_worker_and_code_splitting() {
        // Multi-asset support: a code-split design system (a Shiki/Monaco code
        // block that spawns a Web Worker) needs `base: './'` (so the entry's
        // worker URL is relative and resolves under the path-prefixed
        // `/api/ds-assets/` route), `worker.format: 'es'` (IIFE workers cannot
        // code-split, the hard failure this feature fixes), and no
        // `inlineDynamicImports` (which would forbid chunk emission). A
        // single-file DS still emits exactly one bundle.js under this config.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("base: './'"), "expected relative base, got {config}");
        assert!(config.contains("worker: {"), "expected worker block, got {config}");
        assert!(config.contains("format: 'es',"), "expected worker es format, got {config}");
        assert!(
            !config.contains("inlineDynamicImports: true"),
            "inlineDynamicImports must not be enabled so chunks can emit, got {config}"
        );
        assert!(
            config.contains("chunkFileNames: 'assets/[name]-[hash].js'"),
            "expected hashed chunk names, got {config}"
        );
    }

    #[test]
    fn vite_config_root_points_at_repo_root_not_scratch() {
        // Post-issue-#43: vite root must be the user's repo, not the
        // scratch dir. `.css.ts` files have to sit under viteRoot or
        // `@vanilla-extract/compiler` mishandles their outside-root
        // `/@fs/<abs>` URLs by re-joining them with viteRoot. The
        // scratch's own files (bundle-entry, dist) live inside the
        // repo at `.statecraft-{ci,live}-build/<slug>/` so they're
        // also under root by construction.
        let config = synthesise_vite_config_with_peers(
            Path::new("/home/runner/work/demo/demo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/home/runner/work/demo/demo/src/entry.tsx"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(
            config.contains("root: \"/home/runner/work/demo/demo\""),
            "expected vite root = repo_root literal, got {config}"
        );
        // lib.entry still references the scratch dir via __dirname, and
        // the scratch lives inside the repo
        // (`.statecraft-{ci,live}-build/<slug>/`), so this path is
        // also under root.
        assert!(
            config.contains("entry: resolve(__dirname, 'bundle-entry.tsx')"),
            "expected lib.entry via __dirname, got {config}"
        );
    }

    #[test]
    fn vite_config_omits_css_and_resolve_blocks_when_no_bundle_config() {
        // Default (no scss-shared, no aliases) must not introduce `css:` or
        // `resolve:` blocks, so pre-feature sidecars stay byte-identical and
        // Vite's defaults govern.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::Vue,
            "bundle-entry.ts",
            Path::new("/tmp/repo/src/entry.ts"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(!config.contains("preprocessorOptions"), "got {config}");
        assert!(!config.contains("additionalData"), "got {config}");
        // The substring "resolve:" appears in the existing
        // `import { ..., resolve } from 'node:path'` line and `entry: resolve(...)`,
        // so assert specifically on the resolve.alias block markers.
        assert!(!config.contains("alias: {"), "got {config}");
    }

    #[test]
    fn vite_config_emits_scss_additional_data_when_set() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::Vue,
            "bundle-entry.ts",
            Path::new("/tmp/repo/src/entry.ts"),
            &["src/styles/common-imports.scss".to_string()],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("preprocessorOptions"), "got {config}");
        assert!(config.contains("additionalData"), "got {config}");
        // Path resolved against repo_root → absolute, with forward slashes.
        assert!(
            config.contains("/tmp/repo/src/styles/common-imports.scss"),
            "got {config}"
        );
        // A `@use … as *` directive is emitted rather than a raw
        // concatenation, so the file's own relative imports work and (issue
        // #249) consuming files can still write their own `@use` lines.
        assert!(config.contains("@use"), "got {config}");
        assert!(!config.contains("@import"), "got {config}");
    }

    /// Issue #249: `scssShared` is a list because one directive can only
    /// satisfy one module. twenty-ui's vite config injects three (functions,
    /// mixins, breakpoints) and adds a load path so their own bare `@use`s
    /// resolve.
    #[test]
    fn vite_config_emits_every_scss_shared_in_order_plus_load_paths() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[
                "src/styles/abstracts/_functions.scss".to_string(),
                "src/styles/abstracts/_mixins.scss".to_string(),
                "src/styles/abstracts/_breakpoints.scss".to_string(),
            ],
            &["src/styles".to_string()],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        // All three, in the order the manifest declared. That order decides
        // the emitted CSS order and which `as *` member wins a name collision.
        let functions = config.find("_functions.scss").expect("functions imported");
        let mixins = config.find("_mixins.scss").expect("mixins imported");
        let breakpoints = config.find("_breakpoints.scss").expect("breakpoints imported");
        assert!(functions < mixins && mixins < breakpoints, "got {config}");
        assert_eq!(config.matches("@use").count(), 3, "got {config}");
        // Both spellings: the scratch's Vite 5.4 + sass-embedded defaults to
        // the legacy API (`includePaths`) while `modern-compiler` uses
        // `loadPaths`. Emitting both is correct under either.
        assert!(config.contains("loadPaths: [\"/tmp/repo/src/styles\"]"), "got {config}");
        assert!(config.contains("includePaths: [\"/tmp/repo/src/styles\"]"), "got {config}");
    }

    /// The regression that made `scssShared` unusable on any modern-Sass repo
    /// (issue #249, second failure mode). Vite prepends `additionalData` as
    /// line 1 of every SCSS file; Sass requires `@use` to precede all other
    /// rules, so injecting an `@import` made every consuming file that had its
    /// own `@use` fail with "@use rules must be written before any other
    /// rules". Two such files out of 129 killed the whole twenty-ui bundle.
    #[test]
    fn scss_shared_injects_use_not_import() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &["src/styles/_shared.scss".to_string()],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(
            config.contains("@use \\\"/tmp/repo/src/styles/_shared.scss\\\" as *;"),
            "got {config}"
        );
        // `as *` is not optional: without it the shared file's members become
        // namespaced and every existing `$var` / `@include mixin` in the
        // design system stops resolving.
        assert!(config.contains("as *"), "got {config}");
        assert!(!config.contains("@import"), "got {config}");
    }

    /// A load path with no shared files is a legitimate configuration (the
    /// repo's own `.scss` files use bare `@use`, nothing needs prepending).
    #[test]
    fn vite_config_emits_load_paths_without_shared_files() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &["src/styles".to_string()],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("preprocessorOptions"), "got {config}");
        assert!(config.contains("loadPaths"), "got {config}");
        assert!(!config.contains("additionalData"), "got {config}");
    }

    #[test]
    fn vite_config_emits_resolve_alias_when_set() {
        let aliases = vec![
            BundleAlias { name: "@".into(), target: AliasTarget::Path("src".into()), index: 0 },
            BundleAlias { name: "@acme".into(), target: AliasTarget::Path("packages/shared".into()), index: 1 },
        ];
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::Vue,
            "bundle-entry.ts",
            Path::new("/tmp/repo/src/entry.ts"),
            &[],
            &[],
            &aliases,
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("resolve: {"), "got {config}");
        assert!(config.contains("alias: {"), "got {config}");
        assert!(config.contains("\"@\""), "got {config}");
        assert!(config.contains("\"@acme\""), "got {config}");
        // Both alias paths emitted as resolve(repo_root, path); the
        // generated JS calls Node's path.resolve at config-eval time.
        assert!(config.contains("\"src\""), "got {config}");
        assert!(config.contains("\"packages/shared\""), "got {config}");
    }

    #[test]
    fn vite_config_emits_resolve_conditions_when_set() {
        // Storybook's `code` condition is the motivating case: bundle
        // entry imports `storybook/theming`, package.json exports map
        // points the `code` condition at `./src/theming/index.ts` and
        // `default` at the unbuilt `./dist/...`. Without
        // `resolve.conditions: ['code']` Vite picks `default` and the
        // build fails.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &[],
            &[],
            &["code".to_string(), "source".to_string()],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("resolve: {"), "got {config}");
        assert!(config.contains("conditions: [\"code\", \"source\"]"), "got {config}");
        // No alias block when only conditions are set.
        assert!(!config.contains("alias: {"), "got {config}");
    }

    #[test]
    fn vite_config_resolve_block_omitted_when_both_empty() {
        // No `resolve:` block at all when neither aliases nor conditions
        // are supplied, so old behaviour is preserved.
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(!config.contains("resolve: {"), "got {config}");
    }

    #[test]
    fn vite_config_emits_both_alias_and_conditions_together() {
        let aliases = vec![
            BundleAlias { name: "@".into(), target: AliasTarget::Path("src".into()), index: 0 },
        ];
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            Path::new("/tmp/repo/src/entry.tsx"),
            &[],
            &[],
            &aliases,
            &["code".to_string()],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(config.contains("resolve: {"), "got {config}");
        assert!(config.contains("alias: {"), "got {config}");
        assert!(config.contains("conditions: [\"code\"]"), "got {config}");
    }

    #[test]
    fn find_entry_tsconfig_picks_nearest_to_entry() {
        // Layout:
        //   <root>/tsconfig.json            (root config — sibling of repo root)
        //   <root>/packages/ui/tsconfig.json (closer to entry — should win)
        //   <root>/packages/ui/src/Button.tsx (the entry)
        let root = tempfile::tempdir().unwrap();
        let pkg_dir = root.path().join("packages").join("ui");
        let src_dir = pkg_dir.join("src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(root.path().join("tsconfig.json"), "{}").unwrap();
        fs::write(pkg_dir.join("tsconfig.json"), "{}").unwrap();
        let entry = src_dir.join("Button.tsx");
        fs::write(&entry, "").unwrap();

        let found = find_entry_tsconfig(&entry, root.path()).expect("expected a tsconfig");
        assert_eq!(found, pkg_dir.join("tsconfig.json"));
    }

    #[test]
    fn find_entry_tsconfig_falls_back_to_root_when_only_root_has_one() {
        // No tsconfig.json in the entry's package, so walk up should find
        // the root one and stop there.
        let root = tempfile::tempdir().unwrap();
        let src_dir = root.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(root.path().join("tsconfig.json"), "{}").unwrap();
        let entry = src_dir.join("entry.tsx");
        fs::write(&entry, "").unwrap();

        let found = find_entry_tsconfig(&entry, root.path()).expect("expected root tsconfig");
        assert_eq!(found, root.path().join("tsconfig.json"));
    }

    #[test]
    fn find_entry_tsconfig_returns_none_for_js_only_repos() {
        // No tsconfig anywhere, so the synthesise_vite_config caller falls
        // back to the plugin's whole-repo `root:` default, preserving
        // pre-fix behaviour for repos that don't use TypeScript paths at
        // all.
        let root = tempfile::tempdir().unwrap();
        let src_dir = root.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();
        let entry = src_dir.join("entry.jsx");
        fs::write(&entry, "").unwrap();

        assert_eq!(find_entry_tsconfig(&entry, root.path()), None);
    }

    #[test]
    fn vite_config_uses_projects_when_entry_tsconfig_exists() {
        // Real layout on disk so find_entry_tsconfig has something to
        // walk to. The emitted vite config should pin tsconfigPaths to
        // that file via `projects: [...]` instead of the whole-repo
        // `root: ...` default.
        let root = tempfile::tempdir().unwrap();
        let pkg_dir = root.path().join("packages").join("ui");
        fs::create_dir_all(pkg_dir.join("src")).unwrap();
        fs::write(pkg_dir.join("tsconfig.json"), "{}").unwrap();
        let entry = pkg_dir.join("src").join("Button.tsx");
        fs::write(&entry, "").unwrap();

        let config = synthesise_vite_config_with_peers(
            root.path(),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            &entry,
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(
            config.contains("projects: ["),
            "expected `projects: [...]`, got: {config}",
        );
        assert!(
            config.contains("tsconfig.json"),
            "expected a tsconfig.json reference, got: {config}",
        );
        // The whole-repo `tsconfigPaths({ root: ... })` fallback shouldn't
        // appear when `projects: [...]` kicks in. Match the plugin-arg
        // pattern specifically: the vite config now has a separate
        // top-level `root: <repo>` (post-issue-#43 fix) that uses the
        // same `root:` token but isn't related.
        assert!(
            !config.contains("tsconfigPaths({ root:"),
            "shouldn't have whole-repo `tsconfigPaths({{ root: ... }})` fallback when projects: is in play, got: {config}",
        );
    }

    #[test]
    fn vite_config_falls_back_to_root_when_no_tsconfig() {
        // No tsconfig anywhere → preserve pre-fix `root: <repo>` shape so
        // JS-only repos keep working unchanged.
        let root = tempfile::tempdir().unwrap();
        let src_dir = root.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();
        let entry = src_dir.join("entry.jsx");
        fs::write(&entry, "").unwrap();

        let config = synthesise_vite_config_with_peers(
            root.path(),
            TailwindMode::None,
            &[],
            Framework::React,
            "bundle-entry.tsx",
            &entry,
            &[],
            &[],
            &[],
            &[],
            &[],
            None,
            None,
            None, &Default::default(),
        );
        assert!(
            !config.contains("projects: ["),
            "no tsconfig means no `projects:` arg, got: {config}",
        );
        assert!(
            config.contains("root: "),
            "expected the `root: ...` fallback, got: {config}",
        );
    }

    #[test]
    fn extract_error_excerpt_finds_first_error_line_and_context() {
        // Approximation of an actual Vikunja log. The excerpt should
        // start at the first error marker and include the actionable
        // line, dropping V8 stack frames.
        let log = "=== stdout ===\nvite v5.4.21 building for production...\n\
                   transforming...\n✓ 7 modules transformed.\n\n=== stderr ===\n\
                   x Build failed in 85ms\nerror during build:\n\
                   [vite]: Rollup failed to resolve import \"@/i18n/lang/en.json\" from \"frame.vue\".\n\
                   This is most likely unintended because it can break your application at runtime.\n\
                       at viteWarn (file:///path/to/vite.js:65855:17)\n\
                       at onRollupWarning (file:///path/to/vite.js:65887:5)\n";
        let excerpt = extract_error_excerpt(log);
        assert!(excerpt.contains("Build failed"), "got {excerpt}");
        assert!(
            excerpt.contains("@/i18n/lang/en.json"),
            "got {excerpt}"
        );
        // Stack frames dropped.
        assert!(!excerpt.contains("viteWarn"), "got {excerpt}");
        assert!(!excerpt.contains("file:///"), "got {excerpt}");
    }

    #[test]
    fn extract_error_excerpt_returns_empty_when_no_marker_present() {
        let log = "vite v5.4.21 building for production...\nbuilding modules...\n";
        assert_eq!(extract_error_excerpt(log), "");
    }

    #[test]
    fn extract_error_excerpt_strips_ansi_codes() {
        let log = "\x1b[31merror\x1b[0m: \x1b[1msomething broke\x1b[22m";
        let excerpt = extract_error_excerpt(log);
        assert!(!excerpt.contains('\x1b'), "got {excerpt:?}");
        assert!(excerpt.contains("error"), "got {excerpt:?}");
        assert!(excerpt.contains("something broke"), "got {excerpt:?}");
    }

    #[test]
    fn extract_error_excerpt_caps_long_logs() {
        // A pathological log with thousands of error-marker lines must
        // still produce a bounded excerpt.
        let big = "error: line\n".repeat(2000);
        let excerpt = extract_error_excerpt(&big);
        // Soft cap is 25 lines; allow some slack for the truncation
        // marker. Hard upper bound: well under the original log size.
        assert!(excerpt.len() < 4096, "len={}", excerpt.len());
        assert!(excerpt.contains("truncated"), "got {excerpt}");
    }

    #[test]
    fn install_excerpt_surfaces_buried_npm_etarget() {
        // Mattermost trial (round-4) reproduction: real `npm error code
        // ETARGET` line buried under five npm warns. The excerpt must
        // include the ETARGET line + the "No matching version" detail
        // that follows it, not just the leading warnings.
        let stderr = "\
npm warn EBADENGINE Unsupported engine {
npm warn EBADENGINE   package: undefined,
npm warn EBADENGINE   required: { node: '^24', npm: '^11' },
npm warn EBADENGINE   current: { node: 'v25.7.0', npm: '11.10.1' }
npm warn EBADENGINE }
npm warn skipping integrity check for git dependency ssh://git@github.com/foo/bar.git
npm warn deprecated whatwg-encoding@3.1.1: Use @exodus/bytes instead
npm error code 1
npm error git dep preparation failed
npm error command /Users/u/.nvm/versions/node/v25.7.0/bin/node /Users/u/.nvm/versions/node/v25.7.0/lib/node_modules/npm/bin/npm-cli.js install --force
npm error npm error code ETARGET
npm error npm error notarget No matching version found for schema-utils@4.3.2.
npm error npm error notarget In most cases you or one of your dependencies are requesting
";
        let excerpt = install_failure_excerpt(stderr);
        assert!(
            excerpt.contains("npm error code ETARGET"),
            "missing ETARGET marker — got:\n{excerpt}"
        );
        assert!(
            excerpt.contains("No matching version found for schema-utils@4.3.2"),
            "missing detail line — got:\n{excerpt}"
        );
    }

    #[test]
    fn install_excerpt_surfaces_pnpm_err_code() {
        // pnpm's diagnostic codes can appear after a banner of
        // `Progress:` lines or info chatter.
        let stderr = "\
Progress: resolved 200, reused 0, downloaded 100
Progress: resolved 400, reused 0, downloaded 200
Lockfile is up to date, resolution step is skipped
 ERR_PNPM_NO_PKG_MANIFEST  No package.json found in /tmp/wrong-dir
This error happened while installing a direct dependency of /tmp/wrong-dir
";
        let excerpt = install_failure_excerpt(stderr);
        assert!(
            excerpt.contains("ERR_PNPM_NO_PKG_MANIFEST"),
            "missing pnpm code — got:\n{excerpt}"
        );
    }

    #[test]
    fn install_excerpt_falls_back_to_first_lines() {
        // No priority markers: behave like the original first-8 slice.
        let stderr = "info Visit https://yarnpkg.com\n\
                      info Building fresh node_modules\n\
                      [1/4] Resolving packages\n\
                      [2/4] Fetching packages\n\
                      [3/4] Linking dependencies\n\
                      [4/4] Building fresh packages\n\
                      Done in 12.34s\n";
        let excerpt = install_failure_excerpt(stderr);
        assert!(excerpt.starts_with("info Visit"), "got:\n{excerpt}");
        // 7 lines in fixture, all fit within the 8-line cap.
        assert!(excerpt.contains("Done in 12.34s"), "got:\n{excerpt}");
    }

    #[test]
    fn install_excerpt_ignores_non_code_npm_error_lines() {
        // `npm error <text>` (without "code ") shouldn't trigger the
        // priority pass; those are noisy chatter lines, not the
        // top-of-error code.
        let stderr = "\
npm error A complete log of this run can be found in:
npm error A complete log
npm error /tmp/foo
real error message line eight
";
        // No priority marker; falls back to first 8 lines (all of them
        // since the fixture is 4 lines).
        let excerpt = install_failure_excerpt(stderr);
        assert!(
            excerpt.starts_with("npm error A complete log of this run can be found in:"),
            "got:\n{excerpt}"
        );
    }

    #[test]
    fn enotempty_rmdir_detected_in_npm_stderr() {
        // Affine round-7 reproduction. The actual stderr shape from
        // npm 10/11 includes both `code ENOTEMPTY` and `syscall rmdir`
        // a few lines apart.
        let stderr = "\
npm error code ENOTEMPTY
npm error syscall rmdir
npm error path /tmp/.statecraft-live-build/foo/node_modules/rxjs/dist/cjs/internal/ajax
npm error errno -66
npm error ENOTEMPTY: directory not empty, rmdir '/tmp/.statecraft-live-build/foo/node_modules/rxjs/dist/cjs/internal/ajax'
";
        assert!(is_enotempty_rmdir(stderr));
    }

    #[test]
    fn enotempty_alone_doesnt_match_without_rmdir_context() {
        // The retry only helps for rmdir-during-cleanup failures.
        // An ENOTEMPTY in some other context shouldn't trigger the
        // wipe-and-retry path.
        let stderr = "npm error code ENOTEMPTY\nnpm error path /foo/bar\nnpm error unrelated context\n";
        assert!(!is_enotempty_rmdir(stderr));
    }

    #[test]
    fn rmdir_without_enotempty_doesnt_match() {
        let stderr = "npm error syscall rmdir\nnpm error code EPERM\n";
        assert!(!is_enotempty_rmdir(stderr));
    }

    #[test]
    fn matches_errno_66_alone() {
        // Older npm versions show `errno -66` without spelling out
        // "rmdir" in the same window. Still want to catch.
        let stderr = "npm error code ENOTEMPTY\nnpm error errno -66\nnpm error path /foo\n";
        assert!(is_enotempty_rmdir(stderr));
    }

    #[test]
    fn npm_arborist_invalid_version_matches_rollup_native() {
        // npm 11 / Node 22+ hitting rollup's platform-optional native
        // packages: a bare `Invalid Version:` with an empty version,
        // emitted from the arborist idealTree/reify stack.
        let stderr = "\
npm error Invalid Version:
npm error     at new SemVer (/usr/lib/node_modules/npm/node_modules/semver/classes/semver.js:38:13)
npm error     at Arborist.[idealTreeBuildStep] (/usr/lib/node_modules/npm/node_modules/@npmcli/arborist/lib/arborist/build-ideal-tree.js:1)
npm error     while resolving @rollup/rollup-linux-x64-gnu
";
        assert!(is_npm_arborist_invalid_version(stderr));
    }

    #[test]
    fn npm_arborist_invalid_version_matches_on_rollup_token_alone() {
        // Even without the arborist stack words, the @rollup/rollup-
        // platform package name next to "Invalid Version" is enough.
        let stderr = "npm error Invalid Version: \nnpm error path .../@rollup/rollup-darwin-arm64\n";
        assert!(is_npm_arborist_invalid_version(stderr));
    }

    #[test]
    fn npm_arborist_invalid_version_matches_bare_empty_version_stderr() {
        // The real-world default-loglevel form: bare empty version, no
        // arborist or rollup marker on stderr (those stay in the debug log
        // file). This is what reached the classifier in the demo-linear-linaria
        // failure.
        let stderr = "npm error Invalid Version: \nnpm error A complete log of this run can be found in: /Users/x/.npm/_logs/...-debug-0.log\n";
        assert!(is_npm_arborist_invalid_version(stderr));
    }

    #[test]
    fn npm_arborist_invalid_version_ignores_pnpm_catalog_error() {
        // pnpm's `catalog:` protocol failure also says "version" but is a
        // disjoint, repo-config-fixable error and must not be treated as the
        // npm arborist bug (which would trigger a pointless pnpm retry).
        let stderr = "ERR_PNPM_CATALOG_ENTRY_NOT_FOUND_FOR_SPEC  No catalog entry 'invalid version' for catalog: react\n";
        assert!(!is_npm_arborist_invalid_version(stderr));
    }

    #[test]
    fn npm_arborist_invalid_version_ignores_unrelated_invalid_version() {
        // "invalid version" with no arborist/rollup tell shouldn't trip
        // the pnpm-retry path.
        let stderr = "Error: Invalid Version: not-a-semver in some-unrelated-tool\n";
        assert!(!is_npm_arborist_invalid_version(stderr));
    }

    #[test]
    fn pm_internal_crash_matches_the_pnpm_dofetchtostore_crash() {
        // The exact signature that ended a design-system import three times:
        // pnpm 11.5.2, resolved by Corepack from a Last Known Good file cached
        // eleven weeks earlier, throwing while fetching into its own store.
        let stderr = "\
 ERR_PNPM_UNEXPECTED  Cannot destructure property 'verified' of '(intermediate value)' as it is undefined.
";
        // A version carrying a pnpm error code is a diagnosis rather than a
        // crash.
        assert!(!is_package_manager_internal_crash(stderr));

        let crashed = "\
/Users/x/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:1
Cannot destructure property 'verified' of '(intermediate value)' as it is undefined.
    at doFetchToStore (/Users/x/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:98:12)
    at async Object.fetch (/Users/x/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:12:3)
";
        assert!(is_package_manager_internal_crash(crashed));
    }

    #[test]
    fn pm_internal_crash_ignores_a_dependency_postinstall_that_throws() {
        // The false positive that matters: a dependency's own install script
        // throws an identical TypeError. Two things separate it: the top frame
        // is in the script, and both pnpm and npm label a lifecycle failure as
        // one. Either gate alone must reject this.
        let stderr = "\
 ELIFECYCLE  Command failed with exit code 1.
node_modules/sharp/install/check.js:22
TypeError: Cannot read properties of undefined (reading 'platform')
    at module.exports (/repo/node_modules/sharp/install/check.js:22:9)
    at /Users/x/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:44:1
";
        assert!(!is_package_manager_internal_crash(stderr));
    }

    #[test]
    fn pm_internal_crash_ignores_a_repo_frame_on_top() {
        // No lifecycle label at all, but the top frame is repo code, so the
        // package manager didn't crash: something it ran did.
        let stderr = "\
TypeError: Cannot read properties of null (reading 'presets')
    at loadConfig (/repo/scripts/postinstall.mjs:8:20)
    at /Users/x/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:44:1
";
        assert!(!is_package_manager_internal_crash(stderr));
    }

    #[test]
    fn store_corruption_is_not_a_broken_package_manager() {
        // The real failure, verbatim from a design-system import on 2026-09-01.
        // The pinned retry to 11.23.0 failed at the identical line: no version
        // change can fix a corrupt store.
        let crashed = "Packages are cloned from the content-addressable store to the virtual store.\n             [ERROR] Cannot destructure property 'verified' of '(intermediate value)' as it is undefined.\n\n             pnpm: Cannot destructure property 'verified' of '(intermediate value)' as it is undefined.\n             \x20   at doFetchToStore (file:///Users/x/.cache/node/corepack/v1/pnpm/11.24.0/dist/pnpm.mjs:180680:27)";
        // It is an internal crash by the generic predicate, which is why the
        // narrower one has to be consulted first.
        assert!(is_package_manager_internal_crash(crashed));
        assert!(is_package_manager_store_corruption(crashed));
    }

    #[test]
    fn a_genuine_package_manager_crash_is_not_store_corruption() {
        let crashed = "pnpm: TypeError: Cannot read properties of undefined (reading 'name')\n             \x20   at resolveDependencies (file:///Users/x/.cache/node/corepack/v1/pnpm/11.24.0/dist/pnpm.mjs:12:3)";
        assert!(is_package_manager_internal_crash(crashed));
        assert!(!is_package_manager_store_corruption(crashed));
    }

    #[test]
    fn a_diagnosed_pnpm_error_is_neither() {
        let diagnosed = "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile\n             \x20   at doFetchToStore (file:///Users/x/.cache/node/corepack/v1/pnpm/11.24.0/dist/pnpm.mjs:1:1)";
        assert!(!is_package_manager_store_corruption(diagnosed));
    }

    #[test]
    fn pm_internal_crash_does_not_steal_the_npm_arborist_signatures() {
        // npm's own resolver crashes have narrower predicates with better
        // advice. If this one matched them it would win or lose on arm
        // ordering alone, which is exactly the bug class it exists to fix.
        let ruleset = "\
npm error Cannot read properties of undefined (reading 'ruleset')
npm error A complete log of this run can be found in: /Users/x/.npm/_logs/...-debug-0.log
";
        assert!(is_npm11_ruleset_bug(ruleset));
        assert!(!is_package_manager_internal_crash(ruleset));
    }

    #[test]
    fn pm_internal_crash_ignores_unrelated_install_failures() {
        // Neither a runtime throw nor a package-manager frame.
        assert!(!is_package_manager_internal_crash(
            " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\"\n"
        ));
        assert!(!is_package_manager_internal_crash(
            "npm error code ETIMEDOUT\nnpm error network request to https://registry.npmjs.org failed\n"
        ));
        assert!(!is_package_manager_internal_crash(
            "sh: pnpm: command not found\n"
        ));
    }

    #[test]
    fn classify_install_error_recognises_a_crashed_package_manager() {
        // A crash whose top frame is in the manager's dist but not on the
        // store-fetch path: a genuinely broken build, where naming a version
        // is the right advice.
        let stderr = "\
TypeError: Cannot read properties of undefined (reading 'name')
    at resolveDependencies (/root/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:98:12)
";
        let err = classify_install_error("pnpm", Some(1), stderr, "Dependency install failed");
        assert_eq!(err.title, "`pnpm` crashed inside its own code");
        let suggestion = err.suggestion.expect("crashed-pm arm must carry a suggestion");
        // Must name the durable fix, and must not send anyone back round the
        // config-thrashing loop that burned the original run's attempts.
        assert!(suggestion.contains("packageManager"));
        assert!(!suggestion.to_lowercase().contains("lockfile flags will help"));
        assert!(suggestion.contains("already retried once"));
    }

    #[test]
    fn classify_install_error_recognises_a_corrupt_store() {
        // This fixture used to assert the "broken build of pnpm" arm above.
        // It is the same real failure, and that advice was wrong: the pinned
        // retry crashed at the identical line, because the fault is in the
        // shared content-addressable store, not in any pnpm version.
        let stderr = "\
Cannot destructure property 'verified' of '(intermediate value)' as it is undefined.
    at doFetchToStore (/root/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:98:12)
";
        let err = classify_install_error("pnpm", Some(1), stderr, "Dependency install failed");
        assert_eq!(err.title, "pnpm's package store is corrupt on this machine");
        let suggestion = err.suggestion.expect("store-corruption arm must carry a suggestion");
        assert!(suggestion.contains("store prune"));
        // The advice the old arm gave, which cost two design-system imports.
        assert!(suggestion.contains("Do NOT add a `packageManager` field"));
    }

    #[test]
    fn crashed_package_manager_beats_the_missing_binary_arm() {
        // A crash deep in the package manager can print a `no such file or
        // directory` line of its own. Classified as "not installed", the
        // advice would be to install a binary that is present and running.
        // Both crash arms must beat it; this one exercises the store arm,
        // since the ENOENT is a store path.
        let stderr = "\
Error: ENOENT: no such file or directory, open '/tmp/store/v10/files/ab/cd'
    at doFetchToStore (/root/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:98:12)
TypeError: Cannot read properties of undefined (reading 'verified')
";
        let err = classify_install_error("pnpm", Some(1), stderr, "Dependency install failed");
        assert_eq!(err.title, "pnpm's package store is corrupt on this machine");

        // And the same, off the store path: still a crash, never "not installed".
        let elsewhere = "\
Error: ENOENT: no such file or directory, open '/tmp/whatever'
    at resolveDependencies (/root/.cache/node/corepack/v1/pnpm/11.5.2/dist/pnpm.mjs:98:12)
TypeError: Cannot read properties of undefined (reading 'name')
";
        let err = classify_install_error("pnpm", Some(1), elsewhere, "Dependency install failed");
        assert_eq!(err.title, "`pnpm` crashed inside its own code");
    }

    #[test]
    fn known_good_versions_cover_only_the_corepack_managed_managers() {
        // npm ships with Node and bun is a static binary, so neither has a
        // version Corepack could have chosen badly, and npm's crashes have
        // their own retry paths.
        assert!(known_good_version(PackageManager::Pnpm).is_some());
        assert!(known_good_version(PackageManager::Yarn).is_some());
        assert!(known_good_version(PackageManager::Npm).is_none());
        assert!(known_good_version(PackageManager::Bun).is_none());
    }

    #[test]
    fn npm11_ruleset_bug_matches_real_stderr() {
        // The exact signature from issue #169 (primer/react, npm@11,
        // lockfile-less). npm crashes resolving the tree before installing.
        let stderr = "\
npm error Cannot read properties of undefined (reading 'ruleset')
npm error A complete log of this run can be found in: /Users/x/.npm/_logs/...-debug-0.log
";
        assert!(is_npm11_ruleset_bug(stderr));
    }

    #[test]
    fn npm11_ruleset_bug_ignores_undefined_without_ruleset() {
        // A generic "cannot read properties of undefined" with no `ruleset`
        // tell is a different failure and must not trip the pnpm retry.
        let stderr = "npm error Cannot read properties of undefined (reading 'name')\n";
        assert!(!is_npm11_ruleset_bug(stderr));
    }

    #[test]
    fn npm11_ruleset_bug_ignores_unrelated_pnpm_error() {
        let stderr = "ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@scope%2fpkg: Not Found\n";
        assert!(!is_npm11_ruleset_bug(stderr));
    }

    #[test]
    fn toolchain_install_error_is_honest_about_npm_bug() {
        // When the failure carries the rollup-native signature, the error
        // must not advise "try again" and must flag it as a Statecraft-side
        // toolchain issue with the distinct, streak-tripping title.
        let stderr = "npm error Invalid Version:\nnpm error while resolving @rollup/rollup-linux-x64-gnu\n";
        let tmp = std::env::temp_dir();
        let err = toolchain_install_error(
            &tmp,
            Some(1),
            "",
            stderr,
            ScratchRetryContext::AfterNpmBugPnpm,
            &Default::default(),
        );
        assert_eq!(
            err.title,
            "Build toolchain install hit npm's rollup-native bug"
        );
        let suggestion = err.suggestion.unwrap_or_default();
        assert!(
            !suggestion.to_ascii_lowercase().contains("network blip"),
            "npm-bug suggestion must not advise retrying: {suggestion}"
        );
        assert!(
            suggestion.contains("Statecraft-side"),
            "npm-bug suggestion must own it as Statecraft-side: {suggestion}"
        );
        assert!(
            suggestion.contains("auto-retried this scratch install with pnpm"),
            "AfterNpmBugPnpm context must note the pnpm retry already ran: {suggestion}"
        );
    }

    #[test]
    fn toolchain_install_error_keeps_transient_text_for_generic_failure() {
        // A genuinely transient failure (no npm-bug signature) keeps the
        // "try again" guidance and the generic title. ETIMEDOUT is a network
        // blip, not an ETARGET, and must stay on the generic path.
        let stderr = "npm error network ETIMEDOUT request to https://registry.npmjs.org/vite failed\n";
        let tmp = std::env::temp_dir();
        let err =
            toolchain_install_error(&tmp, Some(1), "", stderr, ScratchRetryContext::None, &Default::default());
        assert_eq!(err.title, "Build toolchain install failed");
        assert!(err
            .suggestion
            .unwrap_or_default()
            .to_ascii_lowercase()
            .contains("network blip"));
    }

    #[test]
    fn is_etarget_matches_npm_etarget_signatures() {
        // The exact shape from issue #177 (fresh `vue` patch publish).
        let stderr = "\
npm error code ETARGET
npm error notarget No matching version found for @vue/compiler-core@3.5.38.
";
        assert!(is_etarget(stderr));
        // Code line alone is enough.
        assert!(is_etarget("npm error code ETARGET\n"));
        // Message text alone is enough (wording varies across npm versions).
        assert!(is_etarget("No matching version found for foo@1.2.3\n"));
    }

    #[test]
    fn is_etarget_ignores_unrelated_failures() {
        // A network timeout or a 404 is a different class and must not trip
        // the ETARGET `--prefer-online` retry + transient wording.
        assert!(!is_etarget(
            "npm error network ETIMEDOUT request to https://registry.npmjs.org/vite failed\n"
        ));
        assert!(!is_etarget("npm error code E404\nnpm error 404 Not Found\n"));
        assert!(!is_etarget("npm error Invalid Version:\n"));
    }

    #[test]
    fn toolchain_install_error_flags_transient_etarget() {
        // An ETARGET must get the distinct transient title + a suggestion that
        // says the same config can succeed once the registry settles, not the
        // generic "retrying just burns attempts" wording (the #177 fix).
        let stderr = "\
npm error code ETARGET
npm error notarget No matching version found for @vue/compiler-core@3.5.38.
";
        let tmp = std::env::temp_dir();
        let err =
            toolchain_install_error(&tmp, Some(1), "", stderr, ScratchRetryContext::AfterEtarget, &Default::default());
        assert_eq!(
            err.title,
            "Build toolchain install hit a transient registry error"
        );
        let suggestion = err.suggestion.unwrap_or_default();
        let lower = suggestion.to_ascii_lowercase();
        assert!(
            lower.contains("transient") && lower.contains("propagat"),
            "ETARGET suggestion must frame it as transient propagation: {suggestion}"
        );
        assert!(
            !lower.contains("burns attempts") && !lower.contains("fail identically"),
            "ETARGET suggestion must NOT use the permanent-failure wording: {suggestion}"
        );
    }

    #[test]
    fn render_user_defines_empty_is_empty() {
        // No defines → no lines, so the surrounding `define:` block
        // stays minimal for the common case.
        assert_eq!(render_user_defines(&[]), "");
    }

    #[test]
    fn render_user_defines_js_quotes_both_key_and_value() {
        // A Vite define value is a string of JS source, so the
        // manifest's text gets one more layer of quoting on the way
        // out. Emitting `"__APP_VERSION__": "1.0.0"` (which this used
        // to do) hands esbuild the bare characters `1.0.0` and fails
        // the build with `Invalid define value`.
        let defines = vec![
            ("BUILD_CONFIG".to_string(), r#"{"branch":"main"}"#.to_string()),
            ("__APP_VERSION__".to_string(), r#""1.0.0""#.to_string()),
        ];
        let out = render_user_defines(&defines);
        assert!(
            out.contains(r#"    "BUILD_CONFIG": "{\"branch\":\"main\"}","#),
            "got:\n{out}"
        );
        assert!(
            out.contains(r#"    "__APP_VERSION__": "\"1.0.0\"","#),
            "got:\n{out}"
        );
    }

    #[test]
    fn render_user_defines_handles_dotted_path_keys() {
        // Vite accepts `process.env.NODE_ENV`-style dotted keys.
        // The render needs to JS-quote the whole key including dots.
        let defines = vec![(
            "process.env.STATIC_FLAG".to_string(),
            "true".to_string(),
        )];
        let out = render_user_defines(&defines);
        assert!(
            out.contains(r#""process.env.STATIC_FLAG": "true","#),
            "got:\n{out}"
        );
    }

    #[test]
    fn render_user_defines_keeps_an_entity_name_a_name() {
        // `globalThis.foo` pasted raw is an expression evaluated in the config
        // module's own scope at config-load time. Quoted, it is the name
        // esbuild substitutes at the use site, which is what
        // `define_value_is_valid` accepts it for.
        let defines = vec![("__ROOT__".to_string(), "globalThis.foo".to_string())];
        let out = render_user_defines(&defines);
        assert!(out.contains(r#""__ROOT__": "globalThis.foo","#), "got:\n{out}");
    }

    /// Issue #263. `extraPackages` installs into the scratch, and node
    /// resolves a bare import by walking up from the importing file, so the
    /// key reached modules we write into the scratch and nothing else. A
    /// repo-owned importer (Nuxt's generated `.nuxt/app.config.mjs` reaching
    /// for `defu`) never looks there, because the scratch is its sibling.
    #[test]
    fn vite_config_emits_an_extra_package_fallback_resolver() {
        let extra: std::collections::BTreeMap<String, String> = [
            ("defu".to_string(), "^6.1.7".to_string()),
            ("@tanstack/vue-table".to_string(), "^8.21.3".to_string()),
        ]
        .into_iter()
        .collect();
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &extra,
        );
        assert!(config.contains("statecraft:extra-package-fallback"), "{config}");
        assert!(config.contains(r#"new Set(["@tanstack/vue-table", "defu"])"#), "{config}");
        // It must be a fallback: normal resolution runs first and wins.
        assert!(
            config.contains("const normal = await this.resolve(source, importer,"),
            "the plugin must try normal resolution before the scratch, got:\n{config}"
        );
        assert!(config.contains("if (normal) return null;"), "{config}");
        // It also has to be in the plugin array, not merely declared.
        let plugins_at = config.find("plugins: [").expect("plugins array");
        let entry_at = config
            .find("   scExtraPackageFallback,")
            .expect("fallback plugin entry");
        assert!(plugins_at < entry_at, "{config}");
    }

    /// The config for a build without the key must be byte-identical to what
    /// it was before the fallback existed. `verify_scratch_snapshot_or_rewrite`
    /// compares these bytes, and a spurious diff would rewrite every scratch.
    #[test]
    fn vite_config_omits_the_fallback_when_no_extra_packages() {
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &Default::default(),
        );
        assert!(!config.contains("extra-package-fallback"), "{config}");
        assert!(!config.contains("SC_EXTRA_PACKAGES"), "{config}");
        assert!(!config.contains("SC_SCRATCH_ANCHOR"), "{config}");
    }

    /// An external resolves at render time through the iframe importmap.
    /// Serving one out of the scratch would put a second copy of a peer into
    /// the bundle, the duplicate-instance class the importmap exists to
    /// prevent, so a name in both lists keeps its external meaning and is
    /// simply not eligible for the fallback.
    #[test]
    fn vite_config_never_serves_an_external_from_the_scratch() {
        let extra: std::collections::BTreeMap<String, String> = [
            ("vue".to_string(), "3.5.0".to_string()),
            ("defu".to_string(), "^6.1.7".to_string()),
        ]
        .into_iter()
        .collect();
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &extra,
        );
        assert!(config.contains(r#"new Set(["defu"])"#), "{config}");
        // `vue` is still external, it just isn't fallback-eligible.
        assert!(config.contains(r#"external: ["vue""#), "{config}");
    }

    /// Every name in `extraPackages` being an external leaves nothing to do,
    /// and the plugin must then not be emitted at all rather than emitted
    /// with an empty Set (which would cost a `resolveId` hook per import for
    /// no possible benefit).
    #[test]
    fn vite_config_omits_the_fallback_when_every_extra_package_is_external() {
        let extra: std::collections::BTreeMap<String, String> =
            [("vue".to_string(), "3.5.0".to_string())].into_iter().collect();
        let config = synthesise_vite_config_with_peers(
            Path::new("/tmp/repo"), TailwindMode::None, &[], Framework::Vue,
            "bundle-entry.ts", Path::new("/tmp/repo/src/entry.ts"),
            &[], &[], &[], &[], &[], None, None, None, &extra,
        );
        assert!(!config.contains("extra-package-fallback"), "{config}");
    }

    // --- issue #263: the scratch package.json is not always all ours -----

    fn extra_pkgs(pairs: &[(&str, &str)]) -> std::collections::BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn is_eresolve_matches_npm_peer_conflicts() {
        assert!(is_eresolve("npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\n"));
        assert!(is_eresolve("npm error Could not resolve dependency:\nnpm error peer vite@\"^5\"\n"));
        assert!(!is_eresolve("npm error code ETARGET\nnpm error notarget No matching version found\n"));
        assert!(!is_eresolve("npm error network request to https://registry.npmjs.org failed\n"));
    }

    /// The generic arm's "no `statecraft.yaml` change can fix it" is true
    /// only when the scratch package.json is entirely ours. With
    /// `extraPackages` declared it is the author's file too, and the claim
    /// sent the reporter of #263 (and the DS-import agent) away from the one
    /// edit that worked.
    #[test]
    fn an_eresolve_with_extra_packages_names_them_and_says_the_manifest_can_fix_it() {
        let stderr = "npm error code ERESOLVE\nnpm error While resolving: unocss@0.61.5\nnpm error Found: vite@7.3.6\n";
        let tmp = std::env::temp_dir();
        let err = toolchain_install_error(
            &tmp,
            Some(1),
            "",
            stderr,
            ScratchRetryContext::None,
            &extra_pkgs(&[("unocss", "0.61.5")]),
        );
        assert!(err.title.contains("extraPackages"), "got {}", err.title);
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("`unocss: \"0.61.5\"`"), "got {suggestion}");
        assert!(suggestion.contains("FIXABLE FROM YOUR MANIFEST"), "got {suggestion}");
        assert!(
            !suggestion.contains("No `statecraft.yaml`"),
            "the false claim must not survive: {suggestion}"
        );
    }

    /// With no `extraPackages`, an ERESOLVE really is ours and the original
    /// wording is correct. The distinct title exists so `bundlerRunner.ts`
    /// can tell the agent to reconsider its config in one case and to stop in
    /// the other; a title that fired for both would tell the agent nothing.
    #[test]
    fn an_eresolve_without_extra_packages_stays_a_statecraft_side_failure() {
        let stderr = "npm error code ERESOLVE\nnpm error unable to resolve dependency tree\n";
        let tmp = std::env::temp_dir();
        let err = toolchain_install_error(
            &tmp, Some(1), "", stderr, ScratchRetryContext::None, &Default::default(),
        );
        assert_eq!(err.title, "Build toolchain install failed");
        let suggestion = err.suggestion.unwrap();
        assert!(suggestion.contains("No `statecraft.yaml`"), "got {suggestion}");
    }

    /// A non-ERESOLVE failure with `extraPackages` declared still must not
    /// claim the scratch package.json is "all plain semver pins" chosen by
    /// Statecraft (it isn't), but it also must not blame the author's
    /// entries for a signature that has nothing to do with them.
    #[test]
    fn a_generic_failure_with_extra_packages_drops_the_all_ours_claim() {
        let stderr = "npm error code ETIMEDOUT\nnpm error network request failed\n";
        let tmp = std::env::temp_dir();
        let err = toolchain_install_error(
            &tmp,
            Some(1),
            "",
            stderr,
            ScratchRetryContext::None,
            &extra_pkgs(&[("defu", "^6.1.7")]),
        );
        assert_eq!(err.title, "Build toolchain install failed");
        let suggestion = err.suggestion.unwrap();
        assert!(!suggestion.contains("all plain semver pins"), "got {suggestion}");
        assert!(!suggestion.contains("No `statecraft.yaml`"), "got {suggestion}");
        assert!(suggestion.contains("build.extraPackages"), "got {suggestion}");
    }
}

#[cfg(test)]
mod leave_repo_unchanged_tests {
    use super::*;

    fn write(dir: &Path, rel: &str, body: &str) {
        let p = dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }

    #[test]
    fn install_command_comes_only_from_what_the_repo_declares() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let none = InstallOverrides::default();
        assert_eq!(install_command_for(dir, &none), None, "nothing names a package manager");

        // Lockfiles are never read to choose.
        write(dir, "pnpm-lock.yaml", "");
        write(dir, "package-lock.json", "{}");
        assert_eq!(install_command_for(dir, &none), None, "a lockfile is not a declaration");

        let pinned = InstallOverrides { package_manager: Some(PackageManager::Yarn), ..Default::default() };
        assert_eq!(install_command_for(dir, &pinned).as_deref(), Some("yarn install"));
        let versioned = InstallOverrides {
            package_manager: Some(PackageManager::Pnpm),
            package_manager_version: Some("10.4.1".into()),
            ..Default::default()
        };
        assert_eq!(install_command_for(dir, &versioned).as_deref(), Some("corepack pnpm@10.4.1 install"));
        let custom = InstallOverrides { install_command: Some("make deps".into()), ..pinned };
        assert_eq!(install_command_for(dir, &custom).as_deref(), Some("make deps"));

        let field = tempfile::tempdir().unwrap();
        write(field.path(), "package.json", r#"{"packageManager":"bun@1.2.0"}"#);
        assert_eq!(install_command_for(field.path(), &none).as_deref(), Some("bun install"));
        write(field.path(), "package.json", r#"{"packageManager":"yarn@4.5.0"}"#);
        assert_eq!(install_command_for(field.path(), &none).as_deref(), Some("corepack yarn install"));
        write(field.path(), "package.json", r#"{"packageManager":"npm@10.9.0"}"#);
        assert_eq!(install_command_for(field.path(), &none).as_deref(), Some("npm install"));
        // `install.packageManager: npm@<v>` runs through Corepack, and the
        // command shown is the one the build runs.
        let npm_versioned = InstallOverrides {
            package_manager: Some(PackageManager::Npm),
            package_manager_version: Some("10.9.0".into()),
            ..Default::default()
        };
        assert_eq!(install_command_for(dir, &npm_versioned).as_deref(), Some("corepack npm@10.9.0 install"));
        assert!(explicit_toolchain(PackageManager::Npm, Some("10.9.0")).unwrap().corepack);
    }

    #[test]
    fn yarn_with_yarn_path_is_never_shown_as_a_bare_yarn() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, ".git/HEAD", "ref: refs/heads/main\n");
        write(repo, ".yarnrc.yml", "nodeLinker: node-modules\nyarnPath: .yarn/releases/yarn-4.5.0.cjs\n");
        write(repo, "packages/app/package.json", r#"{"name":"app"}"#);
        let yarn = InstallOverrides { package_manager: Some(PackageManager::Yarn), ..Default::default() };
        assert_eq!(install_command_for(repo, &yarn).as_deref(), Some("corepack yarn install"));
        // Yarn reads `.yarnrc.yml` from folders above, so a subpackage gets the same.
        assert_eq!(
            install_command_for(&repo.join("packages/app"), &yarn).as_deref(),
            Some("corepack yarn install")
        );
        // A declared install command wins.
        let custom = InstallOverrides { install_command: Some("node .yarn/releases/yarn-4.5.0.cjs".into()), ..yarn };
        assert_eq!(install_command_for(repo, &custom).as_deref(), Some("node .yarn/releases/yarn-4.5.0.cjs"));
    }

    #[test]
    fn the_package_manager_comes_from_statecraft_yaml_then_package_json() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"packageManager":"yarn@4.5.0+sha512.abc"}"#);
        let none = InstallOverrides::default();
        assert_eq!(declared_package_manager(dir, &none), Some((PackageManager::Yarn, None, true)));

        let yaml = InstallOverrides {
            package_manager: Some(PackageManager::Pnpm),
            package_manager_version: Some("10.4.1".into()),
            ..Default::default()
        };
        assert_eq!(
            declared_package_manager(dir, &yaml),
            Some((PackageManager::Pnpm, Some("10.4.1".into()), false)),
            "statecraft.yaml beats package.json"
        );
    }

    #[test]
    fn no_declared_package_manager_is_a_clear_failure_even_with_a_lockfile() {
        for lockfile in ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "package-lock.json"] {
            let tmp = tempfile::tempdir().unwrap();
            write(tmp.path(), lockfile, "");
            write(tmp.path(), "package.json", r#"{"name":"x"}"#);
            let err = resolve_toolchain(tmp.path(), &InstallOverrides::default()).unwrap_err();
            assert_eq!(err.title, PACKAGE_MANAGER_MISSING_TITLE, "{lockfile}");
            assert!(err.detail.contains(&tmp.path().display().to_string()), "{}", err.detail);
            assert_eq!(err.suggestion.as_deref(), Some(PACKAGE_MANAGER_MISSING_FIX));
            assert!(PACKAGE_MANAGER_MISSING_FIX.contains("install.packageManager: pnpm"));
            assert!(PACKAGE_MANAGER_MISSING_FIX.contains("`packageManager` in package.json"));
        }
    }

    #[test]
    fn install_runs_only_when_nothing_is_installed_or_a_command_asks_for_it() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let plain = InstallOverrides::default();
        assert!(install_will_run(dir, &plain));
        write(dir, "node_modules/react/package.json", "{}");
        assert!(!install_will_run(dir, &plain));
        let ws = InstallOverrides { workspace_build_command: Some("pnpm -r build".into()), ..Default::default() };
        assert!(install_will_run(dir, &ws));
        let skip = InstallOverrides { skip_install: true, ..ws };
        assert!(!install_will_run(dir, &skip));
    }

    #[test]
    fn a_statecraft_clone_without_the_install_record_is_not_installed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        // An install that stopped part way left packages but no record.
        write(dir, "node_modules/react/package.json", "{}");
        let clone = InstallOverrides { statecraft_clone: true, ..Default::default() };
        assert!(install_will_run(dir, &clone));
        // The user's own folder counts what is there as installed.
        assert!(!install_will_run(dir, &InstallOverrides::default()));
        write(dir, &format!("node_modules/{INSTALL_DONE_MARKER}"), "");
        assert!(!install_will_run(dir, &clone));
    }

    #[test]
    fn the_install_record_is_written_only_in_a_statecraft_clone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "node_modules/react/package.json", "{}");
        let marker = dir.join("node_modules").join(INSTALL_DONE_MARKER);
        record_install_done(dir, &InstallOverrides::default());
        assert!(!marker.exists(), "nothing is written into the user's folder");
        let clone = InstallOverrides { statecraft_clone: true, ..Default::default() };
        record_install_done(dir, &clone);
        assert!(marker.is_file());
        clear_install_done(dir, &InstallOverrides::default());
        assert!(marker.is_file());
        clear_install_done(dir, &clone);
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn a_statecraft_clone_installs_again_after_an_install_that_stopped() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, "package.json", r#"{"name":"x"}"#);
        write(repo, "src/index.ts", "export const A = 1;\n");
        write(
            repo,
            "statecraft.yaml",
            "build:\n  entry: src/index.ts\n  framework: react\ninstall:\n  installCommand: \"touch node_modules/ran\"\n",
        );
        // Packages from an install that stopped, with no record.
        write(repo, "node_modules/react/package.json", "{}");
        let manifest =
            crate::live_source::manifest::load_manifest(&repo.join("statecraft.yaml")).unwrap();
        let mut inputs = manifest.bundle_inputs();
        inputs.install.statecraft_clone = true;
        let spec = inputs.live_spec(repo, repo.join("scratch"), Vec::new(), false);
        install_phase(&spec, repo, false, None).await.unwrap();
        assert!(repo.join("node_modules/ran").exists(), "the install ran");
        assert!(repo.join("node_modules").join(INSTALL_DONE_MARKER).is_file());
    }

    #[test]
    fn a_failed_build_in_the_users_folder_names_the_install_command() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir, "package.json", r#"{"name":"x","packageManager":"yarn@4.5.0"}"#);
        write(dir, "node_modules/react/package.json", "{}");
        let user = InstallOverrides { leave_repo_unchanged: true, ..Default::default() };
        let hint = packages_not_installed_by_statecraft_hint(dir, &user).expect("a hint");
        assert!(hint.contains("`corepack yarn install`"), "{hint}");
        assert!(hint.contains(&dir.display().to_string()), "{hint}");

        let failed = ImportError::plain("Vite build failed", "Could not resolve \"react-dom\"");
        let err = with_install_hint(failed, Some(hint.clone()), dir, &user);
        assert!(err.suggestion.as_deref().unwrap().contains(&hint));
        assert_eq!(err.command.map(|c| c.command).as_deref(), Some("corepack yarn install"));

        // Failures the install would not fix keep their own message and get
        // no Run button: a config that could not load because a workspace
        // package is not built, a Node built-in in the bundle, and a package
        // that is installed.
        let built_in = format!("Cannot find module '{}/internal/vite-config/dist/index.mjs'", dir.display());
        for detail in [
            built_in.as_str(),
            "The bundle imports `node:http`, from `../data-provider/dist/index.mjs`.",
            "Could not resolve \"react\" from \"src/a.tsx\"",
            "Could not resolve \"react/jsx-runtime\" from \"src/a.tsx\"",
            "Could not resolve \"./missing\" from \"src/a.tsx\"",
        ] {
            let other = with_install_hint(ImportError::plain("Vite build failed", detail), Some(hint.clone()), dir, &user);
            assert_eq!(other.suggestion, None, "{detail}");
            assert!(other.command.is_none(), "{detail}");
        }
        let scoped = with_install_hint(
            ImportError::plain("Vite build failed", "Cannot find package '@acme/ui' imported from /x/vite.config.mjs"),
            Some(hint.clone()),
            dir,
            &user,
        );
        assert!(scoped.suggestion.as_deref().unwrap().contains("could not find `@acme/ui`"));

        // Setup errors already say what to do.
        let setup = ImportError::plain(FOLDER_SETUP_NEEDED_TITLE, "Run this");
        assert_eq!(with_install_hint(setup, Some(hint), dir, &user).suggestion, None);

        // A clone Statecraft made, and a folder with nothing installed, get no hint.
        let clone = InstallOverrides { statecraft_clone: true, ..Default::default() };
        assert_eq!(packages_not_installed_by_statecraft_hint(dir, &clone), None);
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(packages_not_installed_by_statecraft_hint(empty.path(), &user), None);
    }

    #[test]
    fn the_setup_error_names_the_folder_and_every_command() {
        let tmp = tempfile::tempdir().unwrap();
        let install = InstallOverrides {
            package_manager: Some(PackageManager::Pnpm),
            workspace_build_command: Some("pnpm -r build".into()),
            ..Default::default()
        };
        let err = folder_setup_error(tmp.path(), &install, true);
        assert_eq!(err.title, FOLDER_SETUP_NEEDED_TITLE);
        assert!(err.detail.contains(&tmp.path().display().to_string()), "{}", err.detail);
        assert!(err.detail.contains("  pnpm install\n  pnpm -r build"), "{}", err.detail);

        // A lockfile alone names nothing.
        let unknown = tempfile::tempdir().unwrap();
        write(unknown.path(), "yarn.lock", "");
        let err = folder_setup_error(unknown.path(), &InstallOverrides::default(), true);
        assert!(err.detail.contains("does not know which package manager"), "{}", err.detail);
        assert!(err.detail.contains(PACKAGE_MANAGER_MISSING_FIX), "{}", err.detail);
        assert!(err.detail.contains(&unknown.path().display().to_string()), "{}", err.detail);
        assert!(!err.detail.contains("yarn install"), "{}", err.detail);
    }

    #[test]
    fn the_setup_error_says_when_corepack_is_missing_and_offers_no_command_that_cannot_run() {
        use crate::setup_command::SetupCommandSource;
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "package.json", r#"{"name":"x","packageManager":"yarn@4.18.1"}"#);
        let install = InstallOverrides::default();

        // Corepack present: the install command is offered as before.
        let offered = folder_setup_error(tmp.path(), &install, true).command.unwrap();
        assert_eq!(offered.command, "corepack yarn install");

        // Corepack missing: the message says so, lists the Corepack install
        // first, and offers that instead of a command that would fail.
        let err = folder_setup_error(tmp.path(), &install, false);
        assert!(err.detail.contains("Corepack is not installed for the Node this build uses"), "{}", err.detail);
        assert!(err.detail.contains("  npm install -g corepack\n  corepack yarn install"), "{}", err.detail);
        let offered = err.command.unwrap();
        assert_eq!(offered.command, crate::setup_command::COREPACK_INSTALL);
        assert_eq!(offered.source, SetupCommandSource::Corepack);

        // A custom command that calls Corepack, with no package manager
        // declared, has no allowed Corepack install to offer.
        let custom = InstallOverrides { install_command: Some("corepack pnpm install".into()), ..Default::default() };
        let bare = tempfile::tempdir().unwrap();
        let err = folder_setup_error(bare.path(), &custom, false);
        assert!(err.detail.contains("needs Corepack"), "{}", err.detail);
        assert!(err.command.is_none());

        // An npm install never needs Corepack, so its absence changes nothing.
        let npm = InstallOverrides { package_manager: Some(PackageManager::Npm), ..Default::default() };
        let err = folder_setup_error(bare.path(), &npm, false);
        assert!(!err.detail.contains("Corepack"), "{}", err.detail);
        assert_eq!(err.command.unwrap().command, "npm install");
    }

    #[tokio::test]
    async fn install_phase_stops_instead_of_installing() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, "package.json", r#"{"name":"x","packageManager":"npm@10.9.0"}"#);
        write(repo, "src/index.ts", "export const A = 1;\n");
        write(repo, "statecraft.yaml", "build:\n  entry: src/index.ts\n  framework: react\n");
        let manifest =
            crate::live_source::manifest::load_manifest(&repo.join("statecraft.yaml")).unwrap();
        let mut inputs = manifest.bundle_inputs();
        inputs.install.leave_repo_unchanged = true;
        let spec = inputs.live_spec(repo, repo.join("scratch"), Vec::new(), false);
        let err = install_phase(&spec, repo, false, None).await.unwrap_err();
        assert_eq!(err.title, FOLDER_SETUP_NEEDED_TITLE);
        assert!(err.detail.contains("npm install"), "{}", err.detail);
        assert!(!repo.join("node_modules").exists(), "nothing was installed");

        // With packages present, it uses them and installs nothing.
        write(repo, "node_modules/react/package.json", "{}");
        install_phase(&spec, repo, false, None).await.unwrap();
        assert!(!repo.join("node_modules/.package-lock.json").exists());
    }

    #[test]
    fn setup_errors_offer_only_commands_from_declared_sources() {
        use crate::setup_command::SetupCommandSource;
        let tmp = tempfile::tempdir().unwrap();
        let install = InstallOverrides {
            package_manager: Some(PackageManager::Pnpm),
            workspace_build_command: Some("pnpm -r build".into()),
            ..Default::default()
        };
        let offered = folder_setup_error(tmp.path(), &install, true).command.expect("offers the install");
        assert_eq!(offered.command, "pnpm install", "the workspace build is shown, not offered");
        assert_eq!(offered.cwd, tmp.path());
        assert_eq!(offered.source, SetupCommandSource::PackageManager);

        let custom = InstallOverrides { install_command: Some("make deps".into()), ..install };
        let offered = folder_setup_error(tmp.path(), &custom, true).command.unwrap();
        assert_eq!((offered.command.as_str(), offered.source), ("make deps", SetupCommandSource::InstallCommand));

        // Nothing declared: nothing to offer.
        assert!(folder_setup_error(tmp.path(), &InstallOverrides::default(), true).command.is_none());

        let err = corepack_missing_error(tmp.path(), PackageManager::Yarn);
        assert_eq!(err.title, COREPACK_MISSING_TITLE);
        let offered = err.command.unwrap();
        assert_eq!(offered.command, "npm install -g corepack");
        assert_eq!(offered.source, SetupCommandSource::Corepack);
    }

    /// Twenty kept a 1.8 MB `.statecraft-live-build/` after every build. The
    /// results now leave the repo, and only the dev server's folder stays.
    #[test]
    fn a_finished_live_build_leaves_only_the_dev_server_folder_in_the_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let home = tmp.path().join("home");
        let tools = tmp.path().join("tools/node_modules");
        fs::create_dir_all(&tools).unwrap();
        let scratch = scratch_dir_for(&repo, None, "twenty", LIVE_SCRATCH_DIR);
        ensure_local_scratch_dir(&scratch).unwrap();
        write(&scratch, "dist/bundle.js", "export const A = 1;\n");
        write(&scratch, "dist/assets/chunk.js", "");
        write(&scratch, "build.log", "log");
        write(&scratch, "package-exports.json", "{}");
        write(&scratch, "statecraft-entry.js", "");
        write(&scratch, "peers/react.js", "");
        write(&scratch, "serve/statecraft-serve-input.json", "{}");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&tools, scratch.join("node_modules")).unwrap();

        let kept = kept_dir_under(&home, &scratch);
        move_build_files(&scratch, &kept);

        assert!(kept.starts_with(&home));
        assert_eq!(fs::read_to_string(kept.join("dist/bundle.js")).unwrap(), "export const A = 1;\n");
        assert!(kept.join("dist/assets/chunk.js").exists());
        assert!(kept.join("build.log").exists());
        assert!(kept.join("package-exports.json").exists());
        assert!(tools.exists(), "the linked build tools are left alone");
        let left: Vec<String> = fs::read_dir(&scratch)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(left, vec!["serve".to_string()]);

        // With no dev server, nothing of Statecraft's is left in the repo.
        fs::remove_dir_all(scratch.join("serve")).unwrap();
        remove_empty_scratch(&scratch);
        assert!(!repo.join(LIVE_SCRATCH_DIR).exists());
    }

    /// A coding agent's check and a sync build of the same design system use
    /// one folder. The second waits, so neither removes the other's files.
    #[test]
    fn a_second_build_of_the_same_folder_waits_for_the_first() {
        let tmp = tempfile::tempdir().unwrap();
        let lock = tmp.path().join("kept/build.lock");
        let first = lock_file(&lock, false).expect("the first build takes the lock");
        assert!(lock_file(&lock, false).is_none(), "the second build must wait");
        drop(first);
        assert!(lock_file(&lock, false).is_some());
    }

    #[test]
    fn a_live_build_keeps_the_bundler_cache_outside_the_repo() {
        let repo = tempfile::tempdir().unwrap();
        let scratch = scratch_dir_for(repo.path(), None, "ui", LIVE_SCRATCH_DIR);
        let cache = bundler_cache_dir(&scratch).expect("a live build has a kept cache");
        assert!(!cache.starts_with(repo.path()));
        assert!(cache.starts_with(kept_live_build_dir(&scratch)));
        assert_eq!(bundler_cache_dir(&scratch.join(DEV_SERVER_FOLDER)), None);
    }

    #[test]
    fn a_second_build_replaces_the_kept_results() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let home = tmp.path().join("home");
        let scratch = scratch_dir_for(&repo, None, "ui", LIVE_SCRATCH_DIR);
        let kept = kept_dir_under(&home, &scratch);
        write(&scratch, "dist/old-chunk.js", "");
        write(&scratch, "package-exports.json", "{}");
        move_build_files(&scratch, &kept);
        write(&scratch, "dist/bundle.js", "new");
        move_build_files(&scratch, &kept);
        assert!(kept.join("dist/bundle.js").exists());
        assert!(!kept.join("dist/old-chunk.js").exists());
        assert!(!kept.join("package-exports.json").exists(), "a build that wrote no record leaves none");
        assert!(!repo.join(LIVE_SCRATCH_DIR).exists());
    }

    #[test]
    fn two_repos_with_the_same_slug_keep_their_results_apart() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let a = scratch_dir_for(&tmp.path().join("a"), None, "ui", LIVE_SCRATCH_DIR);
        let b = scratch_dir_for(&tmp.path().join("b"), None, "ui", LIVE_SCRATCH_DIR);
        assert_ne!(kept_dir_under(&home, &a), kept_dir_under(&home, &b));
        assert_eq!(kept_dir_under(&home, &a), kept_dir_under(&home, &a));
    }

    #[tokio::test]
    async fn a_live_build_of_a_folder_that_needs_setting_up_creates_no_build_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, "package.json", r#"{"name":"x","packageManager":"npm@10.9.0"}"#);
        write(repo, "src/index.ts", "export const A = 1;\n");
        write(repo, "statecraft.yaml", "build:\n  entry: src/index.ts\n  framework: react\n");
        let manifest =
            crate::live_source::manifest::load_manifest(&repo.join("statecraft.yaml")).unwrap();
        let inputs = manifest.live_build_inputs();
        let scratch = scratch_dir_for(repo, None, "acme", LIVE_SCRATCH_DIR);
        let spec = inputs.live_spec(repo, scratch, Vec::new(), false);
        let err = build_live_bundle(spec, false, None).await.unwrap_err();
        assert_eq!(err.title, FOLDER_SETUP_NEEDED_TITLE);
        assert!(!repo.join(LIVE_SCRATCH_DIR).exists(), "the folder is unchanged");
    }

    #[tokio::test]
    async fn a_live_build_never_installs_on_rebuild() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, "package.json", r#"{"name":"x","packageManager":"pnpm@10.4.1"}"#);
        write(repo, "src/index.ts", "export const A = 1;\n");
        write(
            repo,
            "statecraft.yaml",
            "build:\n  entry: src/index.ts\n  framework: react\ninstall:\n  workspaceBuildCommand: pnpm -r build\n",
        );
        let manifest =
            crate::live_source::manifest::load_manifest(&repo.join("statecraft.yaml")).unwrap();
        let inputs = manifest.live_build_inputs();
        assert!(inputs.install.leave_repo_unchanged);
        let spec = inputs.live_spec(repo, repo.join("scratch"), Vec::new(), false);

        // No packages: the build stops and names the install command.
        let err = install_phase(&spec, repo, false, None).await.unwrap_err();
        assert_eq!(err.title, FOLDER_SETUP_NEEDED_TITLE);
        assert!(err.detail.contains("corepack pnpm install"), "{}", err.detail);

        // Packages present and a workspace build set: nothing installs and the
        // workspace build does not run. A warning names it instead.
        write(repo, "node_modules/react/package.json", "{}");
        let warnings = install_phase(&spec, repo, false, None).await.unwrap();
        assert!(warnings.iter().any(|w| w.code == "workspace_build_not_run"), "{warnings:?}");
        assert!(!repo.join("node_modules/.modules.yaml").exists(), "pnpm did not run");
        workspace_build_phase(&spec, repo, None).await.unwrap();
    }

    #[tokio::test]
    async fn install_phase_refuses_to_guess_the_package_manager() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        write(repo, "package.json", r#"{"name":"x"}"#);
        write(repo, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
        write(repo, "src/index.ts", "export const A = 1;\n");
        write(repo, "statecraft.yaml", "build:\n  entry: src/index.ts\n  framework: react\n");
        let manifest =
            crate::live_source::manifest::load_manifest(&repo.join("statecraft.yaml")).unwrap();
        let inputs = manifest.bundle_inputs();
        let spec = inputs.live_spec(repo, repo.join("scratch"), Vec::new(), false);
        let err = install_phase(&spec, repo, false, None).await.unwrap_err();
        assert_eq!(err.title, PACKAGE_MANAGER_MISSING_TITLE);
        assert!(!repo.join("node_modules").exists(), "nothing was installed");
    }
}

#[cfg(test)]
mod shared_toolchain_tests {
    use super::*;

    const PKG: &str = "{\n  \"name\": \"statecraft-scratch\",\n  \"type\": \"module\",\n  \"private\": true,\n  \"devDependencies\": {\n    \"vite\": \"^7.3.6\"\n  }\n}\n";

    /// A toolchain folder as a finished install leaves it.
    fn installed(root: &Path, pkg: &str) -> PathBuf {
        let dir = root.join(toolchain_key(pkg));
        fs::create_dir_all(dir.join("node_modules/.bin")).unwrap();
        fs::write(dir.join("node_modules/.bin/vite"), "").unwrap();
        fs::write(dir.join("package.json"), pkg).unwrap();
        fs::write(dir.join(".toolchain-pkg-json.cache"), pkg).unwrap();
        dir
    }

    #[test]
    fn the_toolchain_key_follows_the_package_json() {
        assert_eq!(toolchain_key(PKG), toolchain_key(PKG));
        assert_ne!(toolchain_key(PKG), toolchain_key(&PKG.replace("^7.3.6", "^7.3.7")));
        assert_eq!(toolchain_key(PKG).len(), 16);
    }

    /// In the user's folder, the scratch gets only a link to the tools in
    /// Statecraft's data folder. A `node_modules` an older build installed
    /// in the scratch is replaced by the link.
    #[tokio::test]
    async fn a_build_in_the_users_folder_links_the_shared_tools_and_installs_nothing_there() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("build-toolchains");
        let scratch = tmp.path().join("repo/.statecraft-live-build/acme");
        fs::create_dir_all(scratch.join("node_modules/vite")).unwrap();
        fs::write(scratch.join("package.json"), PKG).unwrap();
        let dir = installed(&root, PKG);

        ensure_scratch_toolchain(&scratch, &Default::default(), None, ToolchainHome::Shared(&root))
            .await
            .unwrap();

        let link = scratch.join("node_modules");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(&link).unwrap(), dir.join("node_modules"));
        assert!(scratch.join("node_modules/.bin/vite").exists());
        assert!(!scratch.join("package-lock.json").exists());
        assert!(dir.join(".last-used").exists());

        // A second build finds the link already there.
        ensure_scratch_toolchain(&scratch, &Default::default(), None, ToolchainHome::Shared(&root))
            .await
            .unwrap();
        assert_eq!(fs::read_link(&link).unwrap(), dir.join("node_modules"));
    }

    #[test]
    fn unused_toolchains_and_stopped_installs_are_pruned() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let keep = installed(root, PKG);
        let old = installed(root, &PKG.replace("^7.3.6", "^7.0.0"));
        let recent = installed(root, &PKG.replace("^7.3.6", "^7.1.0"));
        let staging = root.join(".installing-abc");
        fs::create_dir_all(&staging).unwrap();
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(60 * 24 * 60 * 60);
        for (path, file) in [(&old, ".last-used"), (&recent, ".last-used")] {
            fs::write(path.join(file), b"").unwrap();
        }
        let age = |p: &Path, t: std::time::SystemTime| {
            fs::File::options().write(true).open(p).unwrap().set_modified(t).unwrap();
        };
        age(&old.join(".last-used"), long_ago);
        fs::File::open(&staging).unwrap().set_modified(long_ago).unwrap();

        prune_shared_toolchains(root, &keep);

        assert!(keep.exists());
        assert!(recent.exists());
        assert!(!old.exists());
        assert!(!staging.exists());
    }

    /// For real: Statecraft's npm installs Vite into the shared folder, and
    /// the scratch in the user's folder holds only the link. Needs the npm
    /// registry, so it runs only with `--ignored`.
    #[tokio::test]
    #[ignore]
    async fn a_real_install_goes_to_the_shared_folder_and_not_the_users_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("build-toolchains");
        let repo = tmp.path().join("repo");
        let scratch = repo.join(".statecraft-live-build/acme");
        fs::create_dir_all(&scratch).unwrap();
        fs::write(scratch.join("package.json"), PKG).unwrap();

        ensure_scratch_toolchain(&scratch, &Default::default(), None, ToolchainHome::Shared(&root))
            .await
            .unwrap();

        let dir = root.join(toolchain_key(PKG));
        assert!(dir.join("node_modules/vite/package.json").exists());
        assert!(fs::symlink_metadata(scratch.join("node_modules")).unwrap().file_type().is_symlink());
        assert!(scratch.join("node_modules/.bin/vite").exists());
        let in_scratch: Vec<String> = fs::read_dir(&scratch)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let mut in_scratch = in_scratch;
        in_scratch.sort();
        assert_eq!(in_scratch, vec!["node_modules", "package.json"]);
        let staging: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with(".installing-"))
            .collect();
        assert!(staging.is_empty());
    }
}
