The 21 hand-written `statecraft.yaml` files from the Vue sweep behind PR #254,
verbatim, one per repo. They are here as a **negative** corpus: no correct
manifest may trip the misplaced-key check in `live_source/manifest.rs`
(issue #258), and the first version of that check failed 21 of 21 on a
redundant top-level `framework:` — which no amount of reasoning about the
rule would have shown.

Refresh from `~/vue-batch/_results/*/statecraft.yaml` if the sweep is re-run.

Refreshed 2026-09-04 after the second sweep. Five changed: `sakai-vue` (the
invented `tailwindMode:` / `tailwindGlobalsCss:` nested under `tailwind: build:`),
`halo-ui` (a `tailwind.build.config` path, without which the v3 build is now
refused), `nuxt-ui-dashboard` (a `#app/config` shim), `vue-vben-admin` (two
`scope:` names the bundle does not export), and `naive-ui-admin` (a
`frameInstallSource` that had only ever lived in `~/vue-batch/_results/` —
the corpus had been building a bundle that threw before a component evaluated).

Refreshed 2026-09-05 with the fourteen batch-2 manifests that build green
(`~/vue-batch/batch2/manifests/`). They are here for the same reason the first
twenty-one are: they are correct, so no check may refuse them. Between them they
add Less at library scale, `.sass` indented syntax, CSS-in-JS with no stylesheet,
a `defines:` block that is load-bearing at module scope, an `install.installCwd`
that exists only to dodge a Node pin, and two repos with no Vite of their own.

`arco-design-vue` and `tiny-vue` are deliberately NOT here: neither ever built, so
neither is evidence about what a correct manifest looks like.

Refreshed 2026-09-09 with eleven manifests from a design-system onboarding batch
behind issues #293–#303 (Rocket.Chat fuselage, frappe-ui, Artsy palette, Khan
wonder-blocks, monday vibe, SumUp circuit-ui, daily.dev apps, compound-web,
lumen, nulogy, swan-lake). Same reason as the rest: they build, so no check may
refuse them. They are also the first corpus entries that exercise
`rewrite_relative_specifiers` at any scale — frappe-ui alone carries 33
specifiers across four inline source blocks, and the apostrophe in one of its
comments is issue #293.
