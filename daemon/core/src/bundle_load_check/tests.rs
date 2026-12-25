//! Tests for the bundle-load check (issue #275).
//!
//! Two halves. The `classify` tests are pure and always run. The `node` tests
//! drive the embedded bundle the daemon actually ships, which is the only way
//! to assert that what we compiled in behaves: the TypeScript is not otherwise
//! reachable from `cargo test`, and the worker package has no test runner.

use std::path::{Path, PathBuf};

use super::*;
use crate::importer::bundler::Framework;

// ---------------------------------------------------------------------------
// Helpers

struct Dist(PathBuf);

impl Dist {
    /// Write a `dist/`-shaped tree. The first entry is the entry chunk.
    fn new(files: &[(&str, &str)]) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "sc-blc-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        for (name, body) in files {
            let path = dir.join(name);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(path, body).unwrap();
        }
        Self(dir)
    }
    fn entry(&self) -> PathBuf {
        self.0.join("bundle.js")
    }
}

impl Drop for Dist {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn scan(files: &[(&str, &str)], defines: &[String]) -> BundleLoadReport {
    scan_with_peers(files, defines, &[]).await
}

/// `scan` for a Vue design system, whose frames map `vue` and not `react`.
async fn scan_vue(files: &[(&str, &str)]) -> BundleLoadReport {
    scan_for(files, &[], &[], Framework::Vue).await
}

/// `scan` plus the manifest's `peers:` specifiers, i.e. the ones whose exports
/// the check must not claim to know (issue #276).
async fn scan_with_peers(
    files: &[(&str, &str)],
    defines: &[String],
    overridden: &[String],
) -> BundleLoadReport {
    scan_for(files, defines, overridden, Framework::React).await
}

async fn scan_for(
    files: &[(&str, &str)],
    defines: &[String],
    overridden: &[String],
    framework: Framework,
) -> BundleLoadReport {
    let dist = Dist::new(files);
    match check_bundle(&dist.entry(), defines, overridden, framework, None).await {
        Outcome::Ok(report) => *report,
        Outcome::InfraError { reason } => panic!("bundle-load check could not run: {reason}"),
    }
}

fn names(list: &[FreeIdentifier]) -> Vec<&str> {
    list.iter().map(|f| f.name.as_str()).collect()
}

// ---------------------------------------------------------------------------
// The case the issue is about

#[tokio::test]
async fn a_module_scope_read_is_load_fatal() {
    // Vuetify's `packages/vuetify/src/framework.ts:150`, reduced. A build-time
    // constant read at module scope: the bundle dies before a component exists.
    let r = scan(
        &[("bundle.js", "export const version = __VUETIFY_VERSION__;")],
        &[],
    )
    .await;
    assert_eq!(names(&r.fatal_identifiers), vec!["__VUETIFY_VERSION__"]);
    assert!(!r.ok);
}

/// Named negative test. If this goes red, the check is back to refusing
/// design systems that work.
///
/// Six of the 35 emitted bundles on disk report free identifiers, and all six
/// build and render: `vue-flow`, `art-design-pro`, `naive-ui-admin`,
/// `typesense-dashboard`, `vue3-element-admin`, and their siblings. In every
/// one of them the reference sits inside a function body, so it throws only if
/// something calls it, and nothing does. Position is the discriminator, and
/// losing it means a hard failure on all six.
#[tokio::test]
async fn a_free_identifier_inside_a_function_body_is_not_load_fatal() {
    let r = scan(
        &[("bundle.js", "export function f() { return __FOO__; }")],
        &[],
    )
    .await;
    assert!(r.ok, "a name read inside a function must not fail the build");
    assert!(r.fatal_identifiers.is_empty());
    assert_eq!(names(&r.other_free), vec!["__FOO__"]);
}

/// The second half of that discriminator, and it is not obvious: being at
/// module scope is not the same as being evaluated.
///
/// `vue3-element-admin` ends a global-object ladder with
/// `typeof window < "u" ? window : global`. That bare `global` is at module
/// scope, unguarded by any `typeof` test on `global`, and never reached,
/// because `globalThis` answers the first rung in every browser. The first
/// version of this check failed that repo, which renders.
#[tokio::test]
async fn a_never_taken_branch_at_module_scope_is_not_load_fatal() {
    let r = scan(
        &[(
            "bundle.js",
            "export const g = typeof globalThis < \"u\" ? globalThis : global;",
        )],
        &[],
    )
    .await;
    assert!(r.ok, "a conditional branch is not unconditional evaluation");
    assert!(r.fatal_identifiers.is_empty());
}

/// A `typeof` guard is legal on a name nothing defines, and minified bundles
/// are full of them.
#[tokio::test]
async fn a_typeof_guarded_module_scope_read_is_not_reported_at_all() {
    let r = scan(
        &[(
            "bundle.js",
            "export const x = typeof __FOO__ !== 'undefined' ? __FOO__ : 1;",
        )],
        &[],
    )
    .await;
    assert!(r.ok);
    assert!(r.fatal_identifiers.is_empty());
    assert!(r.other_free.is_empty(), "feature detection is not a finding");
}

/// The static equivalent of the agent's runtime probe, which this path cannot
/// run. vue-i18n writes `Eo().__INTLIFY_PROD_DEVTOOLS__ = !1` and then reads
/// the name bare; element-admin's vendored Prism ends `global.Prism = Prism`.
/// A name the bundle plants is defined by the time anything reads it.
#[tokio::test]
async fn a_name_the_bundle_plants_on_an_object_is_not_load_fatal() {
    let r = scan(
        &[("bundle.js", "globalThis.Prism = {}; export const p = Prism;")],
        &[],
    )
    .await;
    assert!(r.ok);
    assert!(r.fatal_identifiers.is_empty());
}

#[tokio::test]
async fn a_class_field_initialiser_is_not_load_fatal() {
    let r = scan(&[("bundle.js", "export class C { x = __FOO__; }")], &[]).await;
    assert!(r.ok);
}

// ---------------------------------------------------------------------------
// The chunk graph, which the lexical scan this replaces never saw at all

#[tokio::test]
async fn a_statically_imported_chunk_is_load_fatal() {
    let r = scan(
        &[
            ("bundle.js", "import './c.js';\nexport const a = 1;"),
            ("c.js", "export const v = __FOO__;"),
        ],
        &[],
    )
    .await;
    assert_eq!(names(&r.fatal_identifiers), vec!["__FOO__"]);
    assert_eq!(r.chunks_scanned, 2, "the scan must follow the chunk graph");
}

/// Without the sibling test above, this one could pass simply because chunk
/// following broke.
#[tokio::test]
async fn a_lazily_imported_chunk_warns_rather_than_failing() {
    let r = scan(
        &[
            ("bundle.js", "export const go = () => import('./c.js');"),
            ("c.js", "export const v = __FOO__;"),
        ],
        &[],
    )
    .await;
    assert!(r.ok, "a lazy chunk throws when it loads, which may be never");
    assert_eq!(names(&r.warn_identifiers), vec!["__FOO__"]);
}

#[tokio::test]
async fn a_missing_chunk_is_counted_and_never_fatal() {
    let r = scan(
        &[("bundle.js", "import './gone.js';\nexport const a = 1;")],
        &[],
    )
    .await;
    assert!(r.ok);
    assert_eq!(r.missing_chunks, 1);
}

#[tokio::test]
async fn declared_defines_are_forgiven() {
    let r = scan(
        &[("bundle.js", "export const version = __VUETIFY_VERSION__;")],
        &["__VUETIFY_VERSION__".to_string()],
    )
    .await;
    assert!(r.ok, "the build substituted it, so it is bound by construction");
}

// ---------------------------------------------------------------------------
// Cause B: a named import the pinned module does not provide

#[tokio::test]
async fn importing_a_name_vue_does_not_export_is_load_fatal() {
    // `nuxt-ui-dashboard`, reduced: its `#imports` shim opened
    // `export * from 'vue'`, which promises every name asked of it.
    let r = scan_vue(&[(
        "bundle.js",
        "import { ref, useState } from 'vue';\nexport const a = ref(1), b = useState;",
    )])
    .await;
    assert_eq!(
        r.fatal_missing_exports,
        vec![MissingExport {
            module: "vue".to_string(),
            name: "useState".to_string(),
        }],
        "`ref` exists and must not be reported; `useState` does not"
    );
    assert!(!r.ok);
}

#[tokio::test]
async fn a_namespace_import_asks_for_no_name_and_is_never_fatal() {
    let r = scan_vue(&[("bundle.js", "import * as vue from 'vue';\nexport const a = vue;")]).await;
    assert!(r.ok, "`import * as` binds the namespace, not a name");
}

/// A design system's own `peers:` entry carries a URL we do not control, so
/// guessing at its exports would manufacture a failure on a bundle that loads.
#[tokio::test]
async fn an_unrecorded_specifier_is_skipped_rather_than_guessed() {
    let r = scan_with_peers(
        &[(
            "bundle.js",
            "import { anything } from 'some-user-peer';\nexport const a = anything;",
        )],
        &[],
        &["some-user-peer".to_string()],
    )
    .await;
    assert!(r.ok);
    assert!(r.fatal_missing_exports.is_empty());
}

// ---------------------------------------------------------------------------
// Issue #276: a specifier the design system re-pinned
//
// `nulogy/design-system` does `import { styled } from "styled-components"` in
// 139 files. The named `styled` export is v6-only, the host pins 5.3.11, and
// `peerExports.json` therefore records 16 names without it. These two tests
// are the same bundle with and without the override, so they pin that the skip
// is scoped to what the manifest actually declared.

/// The reduced form of the bug: with the override, the check passes.
#[tokio::test]
async fn a_specifier_the_design_system_re_pinned_is_skipped() {
    let r = scan_with_peers(
        &[(
            "bundle.js",
            "import { styled } from 'styled-components';\nexport const a = styled;",
        )],
        &[],
        &["styled-components".to_string()],
    )
    .await;
    assert!(
        r.ok,
        "a re-pinned specifier must not be checked against the host pin's export table: {:?}",
        r.fatal_missing_exports
    );
    assert!(r.fatal_missing_exports.is_empty());
}

/// The named negative. Without the override the host pin still governs, so the
/// same import is still refused — the skip is not a blanket amnesty.
#[tokio::test]
async fn the_same_import_without_the_override_is_still_refused() {
    let r = scan(
        &[(
            "bundle.js",
            "import { styled } from 'styled-components';\nexport const a = styled;",
        )],
        &[],
    )
    .await;
    assert!(!r.ok, "the v5 pin exports no `styled`");
    assert!(
        r.fatal_missing_exports
            .iter()
            .any(|m| m.module == "styled-components" && m.name == "styled"),
        "{:?}",
        r.fatal_missing_exports
    );
}

/// An override names one specifier, not every specifier. A second module's
/// missing export is still reported.
#[tokio::test]
async fn an_override_does_not_silence_a_different_module() {
    let r = scan_with_peers(
        &[(
            "bundle.js",
            "import { styled } from 'styled-components';\n\
             import { nope } from 'clsx';\nexport const a = [styled, nope];",
        )],
        &[],
        &["styled-components".to_string()],
    )
    .await;
    assert!(!r.ok);
    assert!(
        r.fatal_missing_exports
            .iter()
            .any(|m| m.module == "clsx" && m.name == "nope"),
        "{:?}",
        r.fatal_missing_exports
    );
    assert!(
        !r.fatal_missing_exports
            .iter()
            .any(|m| m.module == "styled-components"),
        "{:?}",
        r.fatal_missing_exports
    );
}

// ---------------------------------------------------------------------------
// Imports of Node built-in modules, which a browser cannot load

fn modules(list: &[NodeImport]) -> Vec<&str> {
    list.iter().map(|n| n.module.as_str()).collect()
}

/// LibreChat, reduced: tsdown leaves `node:http` as an import at the top of
/// the bundle and wraps each source file's code in `//#region` comments.
#[tokio::test]
async fn a_static_node_import_is_fatal_and_names_the_source_file() {
    let r = scan(
        &[(
            "bundle.js",
            "import http from 'node:http';\n\
             //#region ../../packages/data-provider/src/actions.ts\n\
             export const agent = new http.Agent();\n\
             //#endregion\n",
        )],
        &[],
    )
    .await;
    assert!(!r.ok);
    assert_eq!(
        r.fatal_node_imports,
        vec![NodeImport {
            module: "node:http".to_string(),
            chunk: "bundle.js".to_string(),
            source: Some("packages/data-provider/src/actions.ts".to_string()),
            package: None,
        }]
    );
}

#[tokio::test]
async fn a_bare_built_in_name_in_a_static_chunk_is_fatal_too() {
    let r = scan(
        &[
            ("bundle.js", "import './assets/c.js';\nexport const a = 1;"),
            (
                "assets/c.js",
                "import { readFile } from 'fs/promises';\nexport const r = readFile;",
            ),
        ],
        &[],
    )
    .await;
    assert_eq!(modules(&r.fatal_node_imports), vec!["fs/promises"]);
    assert_eq!(r.fatal_node_imports[0].chunk, "assets/c.js");
    assert_eq!(r.fatal_node_imports[0].source, None, "this chunk has no region comments");
}

/// Named negative. Code that loads a built-in with `import()` inside a
/// function runs only when called, and is often guarded by a check for Node.
#[tokio::test]
async fn a_dynamic_import_of_a_built_in_is_allowed() {
    let r = scan(
        &[(
            "bundle.js",
            "export const load = () => import('node:fs');\nexport const a = 1;",
        )],
        &[],
    )
    .await;
    assert!(r.ok, "{:?}", r.fatal_node_imports);
    assert!(r.fatal_node_imports.is_empty() && r.warn_node_imports.is_empty());
}

#[tokio::test]
async fn a_built_in_in_a_lazily_loaded_chunk_warns() {
    let r = scan(
        &[
            ("bundle.js", "export const go = () => import('./c.js');"),
            ("c.js", "import http from 'node:http';\nexport const h = http;"),
        ],
        &[],
    )
    .await;
    assert!(r.ok);
    assert_eq!(modules(&r.warn_node_imports), vec!["node:http"]);
}

#[tokio::test]
async fn a_built_in_the_manifest_maps_with_peers_is_not_reported() {
    let r = scan_with_peers(
        &[(
            "bundle.js",
            "import { EventEmitter } from 'events';\nexport const e = EventEmitter;",
        )],
        &[],
        &["events".to_string()],
    )
    .await;
    assert!(r.ok, "{:?}", r.fatal_node_imports);
}

#[tokio::test]
async fn the_source_file_comes_from_a_source_map_when_there_is_one() {
    // Line 1, column 0 of the chunk maps to line 1, column 0 of `../src/actions.ts`.
    let map = r#"{"version":3,"sources":["../src/actions.ts"],"names":[],"mappings":"AAAA"}"#;
    let r = scan(
        &[
            (
                "bundle.js",
                "import http from 'node:http';\nexport const h = http;\n//# sourceMappingURL=bundle.js.map\n",
            ),
            ("bundle.js.map", map),
        ],
        &[],
    )
    .await;
    assert_eq!(r.fatal_node_imports[0].source.as_deref(), Some("src/actions.ts"));
}

/// LibreChat's tsdown bundle. Rolldown removed the code that used `node:http`
/// but kept a bare import, hoisted above every `//#region`, where the source
/// map has no entry. The source file comes from the map's `sourcesContent`.
#[tokio::test]
async fn a_hoisted_bare_import_names_the_source_file_that_imports_it() {
    let map = r#"{"version":3,"sources":["../node_modules/axios/index.js","../../data-provider/dist/index.es.js","../src/index.ts"],"sourcesContent":["import 'node:http';\n","import http from 'http';\nexport function other() { return 2; }\n","import { other } from 'librechat-data-provider';\nexport function Button() { return other(); }\n"],"names":[],"mappings":";;;AACA;;;ACAA"}"#;
    let r = scan(
        &[
            (
                "bundle.js",
                "import \"node:http\";\n\
                 \n\
                 //#region ../../data-provider/dist/index.es.js\n\
                 function other() { return 2; }\n\
                 //#endregion\n\
                 //#region src/index.ts\n\
                 export function Button() { return other(); }\n\
                 //#endregion\n\
                 //# sourceMappingURL=bundle.js.map\n",
            ),
            ("bundle.js.map", map),
        ],
        &[],
    )
    .await;
    assert!(!r.ok);
    assert_eq!(
        r.fatal_node_imports[0].source.as_deref(),
        Some("data-provider/dist/index.es.js"),
        "a file outside node_modules is named before one inside it"
    );
}

/// The same bundle with a map that leaves out `sourcesContent`. The source
/// files are read from disk, next to the chunk.
#[tokio::test]
async fn a_hoisted_bare_import_is_traced_through_source_files_on_disk() {
    let map = r#"{"version":3,"sources":["src/index.ts","src/actions.ts"],"names":[],"mappings":";;AAAA"}"#;
    let r = scan(
        &[
            (
                "bundle.js",
                "import \"node:https\";\nexport function Button() { return 1; }\n//# sourceMappingURL=bundle.js.map\n",
            ),
            ("bundle.js.map", map),
            ("src/index.ts", "export function Button() { return 1; }\n"),
            ("src/actions.ts", "import * as https from 'node:https';\nexport const agent = () => new https.Agent();\n"),
        ],
        &[],
    )
    .await;
    assert_eq!(r.fatal_node_imports[0].source.as_deref(), Some("src/actions.ts"));
}

/// Named negative. A source that loads the module with `import()` did not
/// put the static import in the bundle.
#[tokio::test]
async fn a_source_that_only_imports_the_module_dynamically_is_not_named() {
    let map = r#"{"version":3,"sources":["src/lazy.ts"],"sourcesContent":["export const load = () => import('node:http');\n"],"names":[],"mappings":";AAAA"}"#;
    let r = scan(
        &[
            (
                "bundle.js",
                "import \"node:http\";\nexport const a = 1;\n//# sourceMappingURL=bundle.js.map\n",
            ),
            ("bundle.js.map", map),
        ],
        &[],
    )
    .await;
    assert_eq!(r.fatal_node_imports[0].source, None);
}

// ---------------------------------------------------------------------------
// Bare imports of packages the frame cannot resolve

/// LibreChat, reduced: tsdown kept `librechat-data-provider` as an import
/// because that workspace package was not built.
#[tokio::test]
async fn a_bare_import_nothing_provides_is_fatal_and_names_the_source_file() {
    let r = scan(
        &[(
            "bundle.js",
            "import { dataService } from 'librechat-data-provider';\n\
             //#region src/components/Chat.tsx\n\
             export const load = () => dataService.get();\n\
             //#endregion\n",
        )],
        &[],
    )
    .await;
    assert!(!r.ok);
    assert_eq!(
        r.fatal_unprovided_imports,
        vec![UnprovidedImport {
            module: "librechat-data-provider".to_string(),
            chunk: "bundle.js".to_string(),
            source: Some("src/components/Chat.tsx".to_string()),
        }]
    );
    let err = classify(&r, log_path()).unwrap_err();
    assert!(err.title.contains("`librechat-data-provider`"), "{}", err.title);
    assert!(err.detail.contains("src/components/Chat.tsx"), "{}", err.detail);
}

/// Named negative. Host peers, declared peers, the bundle's own `peers/`
/// files, Node built-ins (reported by their own check) and URLs all resolve.
#[tokio::test]
async fn a_bare_import_the_frame_can_resolve_is_not_reported() {
    let r = scan_with_peers(
        &[
            (
                "bundle.js",
                "import React from 'react';\n\
                 import { jsx } from 'react/jsx-runtime';\n\
                 import { LiveProvider } from 'react-live';\n\
                 import { x } from 'my-pinned-peer';\n\
                 import { y } from 'own-peer/sub';\n\
                 import z from 'https://example.com/z.js';\n\
                 export const a = [React, jsx, LiveProvider, x, y, z];",
            ),
            ("peers/own-peer__sub.js", "export const y = 1;"),
        ],
        &[],
        &["my-pinned-peer".to_string()],
    )
    .await;
    assert!(r.fatal_unprovided_imports.is_empty(), "{:?}", r.fatal_unprovided_imports);
    assert!(r.warn_unprovided_imports.is_empty(), "{:?}", r.warn_unprovided_imports);
}

/// The import map depends on the framework: a React frame has no `vue`.
#[tokio::test]
async fn the_frame_import_map_follows_the_framework() {
    let files = [("bundle.js", "import { ref } from 'vue';\nexport const a = ref;")];
    assert!(scan_vue(&files).await.fatal_unprovided_imports.is_empty());
    let react = scan(&files, &[]).await;
    assert_eq!(react.fatal_unprovided_imports[0].module, "vue");
}

/// The Vue frame has no runtime for a `vueVersion` Statecraft does not ship,
/// so the check must not count `vue` as provided for it. A bundle that brings
/// its own `vue` under `peers/` still passes.
#[tokio::test]
async fn a_vue_version_statecraft_does_not_ship_has_no_runtime() {
    let check = |files: Vec<(&'static str, &'static str)>, version: &'static str| async move {
        let dist = Dist::new(&files);
        match check_bundle(&dist.entry(), &[], &[], Framework::Vue, Some(version)).await {
            Outcome::Ok(report) => *report,
            Outcome::InfraError { reason } => panic!("bundle-load check could not run: {reason}"),
        }
    };
    let bundle = ("bundle.js", "import { ref } from 'vue';\nexport const a = ref;");
    let other = check(vec![bundle], "3.4.0").await;
    assert_eq!(other.fatal_unprovided_imports.len(), 1, "{:?}", other.fatal_unprovided_imports);
    assert_eq!(other.fatal_unprovided_imports[0].module, "vue");

    let shipped = check(vec![bundle], crate::importer::bundler::default_vue_version()).await;
    assert!(shipped.fatal_unprovided_imports.is_empty(), "{:?}", shipped.fatal_unprovided_imports);

    let own_vue = check(vec![bundle, ("peers/vue.js", "export const ref = () => {};")], "3.4.0").await;
    assert!(own_vue.fatal_unprovided_imports.is_empty(), "{:?}", own_vue.fatal_unprovided_imports);
}

#[tokio::test]
async fn a_dynamic_import_of_a_missing_package_is_allowed() {
    let r = scan(&[("bundle.js", "export const load = () => import('not-built');")], &[]).await;
    assert!(r.ok, "{:?}", r.fatal_unprovided_imports);
    assert!(r.warn_unprovided_imports.is_empty());
}

#[tokio::test]
async fn a_missing_package_in_a_lazily_loaded_chunk_warns() {
    let r = scan(
        &[
            ("bundle.js", "export const go = () => import('./c.js');"),
            ("c.js", "import { a } from 'not-built';\nexport const b = a;"),
        ],
        &[],
    )
    .await;
    assert!(r.ok);
    assert_eq!(r.warn_unprovided_imports[0].module, "not-built");
    assert_eq!(r.warn_unprovided_imports[0].chunk, "c.js");
    let warnings = classify(&r, log_path()).unwrap();
    assert!(warnings.iter().any(|w| w.code == "bundle_unprovided_import"));
}

// ---------------------------------------------------------------------------
// The `globals` version, asserted against the shipped bytes
//
// `realmGlobals.ts` reads `globals.es2026` and falls back to `es2021`. The repo
// root pins `globals@^15`, which has no `es2026`; the worker pins `^16.5.0`,
// which does. A bundle built from the wrong copy would silently fall back and
// report `Float16Array` and `Iterator` as undefined on every design system,
// quietly shipping a check that fails good bundles. Asserting the source would
// not catch it; asserting what we compiled in does.

#[tokio::test]
async fn the_embedded_bundle_carries_the_es2026_global_set() {
    let r = scan(
        &[(
            "bundle.js",
            "export const a = new Float16Array(1);\nexport const b = Iterator;",
        )],
        &[],
    )
    .await;
    assert!(
        r.ok && r.other_free.is_empty(),
        "es2026 globals were reported as undefined — the embedded bundle was built \
         against globals@15. Check `vite.bundle-load-check.config.ts`'s aliases. Got: {:?}",
        r.other_free
    );
}

// ---------------------------------------------------------------------------
// The pure classifier

fn log_path() -> &'static Path {
    Path::new("/tmp/build.log")
}

fn report_with(fatal: Vec<&str>) -> BundleLoadReport {
    BundleLoadReport {
        fatal_identifiers: fatal
            .into_iter()
            .map(|n| FreeIdentifier {
                name: n.to_string(),
                count: 1,
                module_scope: true,
                load_fatal: true,
            })
            .collect(),
        ..Default::default()
    }
}

#[test]
fn a_sentinel_shaped_name_gets_the_defines_yaml() {
    let err = classify(&report_with(vec!["__VUETIFY_VERSION__"]), log_path()).unwrap_err();
    assert!(err.title.contains("__VUETIFY_VERSION__"));
    let s = err.suggestion.unwrap();
    assert!(s.contains("defines:"), "got: {s}");
    assert!(s.contains("key: __VUETIFY_VERSION__"), "got: {s}");
    assert!(s.contains("VERBATIM"), "the verbatim warning must survive: {s}");
}

/// The `__FOO__` regex selects wording, never policy. Offering a `defines:`
/// block for `ElMessage` would point at the wrong fix.
#[test]
fn a_non_sentinel_name_gets_the_plugins_suggestion_instead() {
    let err = classify(&report_with(vec!["ElMessage"]), log_path()).unwrap_err();
    let s = err.suggestion.unwrap();
    assert!(!s.contains("defines:"), "got: {s}");
    assert!(s.contains("build.pluginsSource:"), "got: {s}");
    assert!(s.contains("build.frameSource:"), "got: {s}");
}

#[test]
fn every_fatal_name_is_listed_not_just_the_first() {
    // A ReferenceError stops at the first name, so a check that reported one
    // at a time would cost a full build per name. The parser has them all.
    let err = classify(&report_with(vec!["__A__", "__B__", "__C__"]), log_path()).unwrap_err();
    for n in ["__A__", "__B__", "__C__"] {
        assert!(err.suggestion.as_ref().unwrap().contains(n), "missing {n}");
    }
    assert!(err.detail.contains("COMPLETE set"));
}

#[test]
fn a_clean_report_produces_no_warnings() {
    let warnings = classify(&BundleLoadReport { ok: true, ..Default::default() }, log_path()).unwrap();
    assert!(warnings.is_empty());
}

/// Named negative test. A check that silently does not run looks exactly like
/// a check that passed, which is the shape of the defect #275 is about.
#[test]
fn a_check_that_could_not_run_warns_rather_than_going_silent() {
    let skipped = BundleLoadReport {
        ok: true,
        skipped: Some("no_bundle_emitted".to_string()),
        ..Default::default()
    };
    let warnings = classify(&skipped, log_path()).unwrap();
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, "bundle_load_check_skipped");

    let direct = scan_unavailable_warning("node not found");
    assert_eq!(direct.code, "bundle_load_check_skipped");
    assert!(direct.message.contains("node not found"));
}

#[test]
fn a_partial_scan_says_so() {
    let partial = BundleLoadReport { ok: true, missing_chunks: 3, ..Default::default() };
    let warnings = classify(&partial, log_path()).unwrap();
    assert_eq!(warnings[0].code, "bundle_load_check_partial");
    assert!(warnings[0].message.contains("not checked"));
}

#[test]
fn a_lazy_finding_becomes_a_warning_not_an_error() {
    let lazy = BundleLoadReport {
        ok: true,
        warn_identifiers: vec![FreeIdentifier {
            name: "__INTLIFY_PROD_DEVTOOLS__".to_string(),
            count: 5,
            module_scope: true,
            load_fatal: false,
        }],
        ..Default::default()
    };
    let warnings = classify(&lazy, log_path()).unwrap();
    assert_eq!(warnings[0].code, "bundle_load_risk");
    assert!(warnings[0].message.contains("__INTLIFY_PROD_DEVTOOLS__"));
}

#[test]
fn a_static_node_import_stops_the_build_and_names_the_file() {
    let report = BundleLoadReport {
        fatal_node_imports: vec![NodeImport {
            module: "node:http".to_string(),
            chunk: "bundle.js".to_string(),
            source: Some("packages/data-provider/src/actions.ts".to_string()),
            package: None,
        }],
        // A Node import is reported ahead of an undefined name in the same bundle.
        ..report_with(vec!["__DEV__"])
    };
    let err = classify(&report, log_path()).unwrap_err();
    assert!(err.title.contains("`node:http`"), "{}", err.title);
    assert!(err.detail.contains("packages/data-provider/src/actions.ts"), "{}", err.detail);
    assert!(err.detail.contains("project check"), "{}", err.detail);
}

#[test]
fn an_unknown_source_names_the_built_file_instead() {
    let report = BundleLoadReport {
        fatal_node_imports: vec![NodeImport {
            module: "fs".to_string(),
            chunk: "assets/index.js".to_string(),
            source: None,
            package: None,
        }],
        ..Default::default()
    };
    let err = classify(&report, log_path()).unwrap_err();
    assert!(err.detail.contains("in the built file `assets/index.js`"), "{}", err.detail);
}

#[test]
fn a_lazy_node_import_becomes_a_warning() {
    let report = BundleLoadReport {
        ok: true,
        warn_node_imports: vec![NodeImport {
            module: "node:http".to_string(),
            chunk: "assets/c.js".to_string(),
            source: None,
            package: None,
        }],
        ..Default::default()
    };
    let warnings = classify(&report, log_path()).unwrap();
    assert_eq!(warnings[0].code, "bundle_node_import");
    assert!(warnings[0].message.contains("`node:http`"));
}

#[test]
fn a_bare_node_import_is_named_from_the_build_drivers_record() {
    let scratch = tempfile::tempdir().unwrap();
    std::fs::write(
        scratch.path().join("node-imports.json"),
        r#"{"http":"node_modules/librechat-data-provider/dist/index.es.js","fs":"src/files.ts"}"#,
    )
    .unwrap();
    let import = |module: &str, source: Option<&str>| NodeImport {
        module: module.to_string(),
        chunk: "bundle.js".to_string(),
        source: source.map(str::to_string),
        package: None,
    };
    let mut report = BundleLoadReport {
        fatal_node_imports: vec![import("node:http", None), import("node:https", None)],
        warn_node_imports: vec![import("fs", Some("src/from-map.ts"))],
        ..Default::default()
    };
    fill_node_import_sources(&mut report, scratch.path());
    assert_eq!(
        report.fatal_node_imports[0].source.as_deref(),
        Some("node_modules/librechat-data-provider/dist/index.es.js")
    );
    assert_eq!(report.fatal_node_imports[1].source, None, "no record for https");
    assert_eq!(report.warn_node_imports[0].source.as_deref(), Some("src/from-map.ts"), "a known source is kept");
    let err = classify(&report, log_path()).unwrap_err();
    assert!(
        err.detail.contains("from `node_modules/librechat-data-provider/dist/index.es.js`"),
        "{}",
        err.detail
    );

    // No record leaves the report as it was.
    let empty = tempfile::tempdir().unwrap();
    let mut report = BundleLoadReport { fatal_node_imports: vec![import("node:http", None)], ..Default::default() };
    fill_node_import_sources(&mut report, empty.path());
    assert_eq!(report.fatal_node_imports[0].source, None);
}

/// LibreChat, reduced. The build driver names the package of a built file
/// that has no source map, and a source file and line when it has one. The
/// title names it too, because the editor's row shows only the title.
#[test]
fn the_title_names_the_file_or_package_that_imports_a_built_in() {
    let scratch = tempfile::tempdir().unwrap();
    std::fs::write(
        scratch.path().join("node-imports.json"),
        r#"{"http":{"source":"../data-provider/dist/index.mjs","package":"librechat-data-provider"},"fs":"../data-provider/src/files.ts:12"}"#,
    )
    .unwrap();
    let import = |module: &str| NodeImport { module: module.to_string(), chunk: "bundle.js".to_string(), ..Default::default() };
    let mut report = BundleLoadReport { fatal_node_imports: vec![import("node:http")], ..Default::default() };
    fill_node_import_sources(&mut report, scratch.path());
    assert_eq!(report.fatal_node_imports[0].package.as_deref(), Some("librechat-data-provider"));
    let err = classify(&report, log_path()).unwrap_err();
    assert_eq!(err.title, "The package `librechat-data-provider` imports the Node built-in module `node:http`");
    assert!(
        err.detail.contains("`node:http`, from `../data-provider/dist/index.mjs` in the package `librechat-data-provider`"),
        "{}",
        err.detail
    );

    let mut report = BundleLoadReport { fatal_node_imports: vec![import("fs")], ..Default::default() };
    fill_node_import_sources(&mut report, scratch.path());
    let err = classify(&report, log_path()).unwrap_err();
    assert_eq!(err.title, "`../data-provider/src/files.ts:12` imports the Node built-in module `fs`");
}

/// tsdown, as in LibreChat: the bundle's `//#region` comment names the built
/// file, so the bundle check already has a source. The build driver's record
/// of the same file, mapped through its source map, replaces it.
#[test]
fn the_build_drivers_record_replaces_a_built_file_named_by_the_bundle() {
    let scratch = tempfile::tempdir().unwrap();
    std::fs::write(
        scratch.path().join("node-imports.json"),
        r#"{"http":{"source":"../data-provider/src/request.ts:3","from":"../data-provider/dist/index.mjs"},"fs":{"source":"../x/dist/a.js","package":"x"}}"#,
    )
    .unwrap();
    let import = |module: &str, source: &str| NodeImport {
        module: module.to_string(),
        chunk: "bundle.js".to_string(),
        source: Some(source.to_string()),
        package: None,
    };
    let mut report = BundleLoadReport {
        fatal_node_imports: vec![
            import("node:http", "../data-provider/dist/index.mjs"),
            import("node:fs", "../x/dist/a.js"),
        ],
        warn_node_imports: vec![import("node:http", "src/other.ts")],
        ..Default::default()
    };
    fill_node_import_sources(&mut report, scratch.path());
    assert_eq!(report.fatal_node_imports[0].source.as_deref(), Some("../data-provider/src/request.ts:3"));
    assert_eq!(report.fatal_node_imports[1].package.as_deref(), Some("x"));
    // Named negative: a different file the bundle named is kept.
    assert_eq!(report.warn_node_imports[0].source.as_deref(), Some("src/other.ts"));
}

#[test]
fn the_title_names_the_file_with_a_bare_import() {
    let report = BundleLoadReport {
        fatal_unprovided_imports: vec![UnprovidedImport {
            module: "@lobehub/icons".to_string(),
            chunk: "bundle.js".to_string(),
            source: Some("src/icons/provider/registry.ts".to_string()),
        }],
        ..Default::default()
    };
    let err = classify(&report, log_path()).unwrap_err();
    assert_eq!(err.title, "`src/icons/provider/registry.ts` imports `@lobehub/icons`, which the canvas cannot find");
    // With no known source, the title says "Bundle".
    let report = BundleLoadReport {
        fatal_unprovided_imports: vec![UnprovidedImport { module: "x".to_string(), chunk: "bundle.js".to_string(), source: None }],
        ..Default::default()
    };
    assert_eq!(classify(&report, log_path()).unwrap_err().title, "Bundle imports `x`, which the canvas cannot find");
}

#[test]
fn build_time_constant_shape_is_recognised() {
    assert!(looks_like_build_time_constant("__DEV__"));
    assert!(looks_like_build_time_constant("__VUETIFY_VERSION__"));
    assert!(looks_like_build_time_constant("__INTLIFY_PROD_DEVTOOLS__"));
    assert!(!looks_like_build_time_constant("ElMessage"));
    assert!(!looks_like_build_time_constant("__foo__"));
    assert!(!looks_like_build_time_constant("____"));
    assert!(!looks_like_build_time_constant("Prism"));
}
