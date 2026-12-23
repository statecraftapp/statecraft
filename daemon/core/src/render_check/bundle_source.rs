//! Find the locally built bundle for a project's design system (issue #285).
//!
//! Four hops, each of which can be absent for an ordinary reason, so every
//! failure names the hop rather than reporting a generic miss. "I could not
//! find the bundle" and "your states are broken" must never read the same: the
//! whole point of this check is that something broken reported OK, and a check
//! that reports broken when it simply could not look is the same mistake
//! facing the other way.
//!
//! It has to be the local build. `renderDsComponents` resolves a bundle's
//! relative chunks against the directory it was read from, and a design system
//! that code-splits — Element Plus, Vuetify, anything Nuxt-shaped — has its
//! chunks beside the entry in `dist/` and nowhere else reachable. The published
//! copy serves them as separate URLs with no local tree to walk.

use std::path::{Path, PathBuf};

use crate::importer::bundler::{kept_live_build_dir, scratch_dir_for, LIVE_SCRATCH_DIR};
use crate::live_source::{manifest::load_manifest, registry};

/// Where a design system's last local build put its entry bundle.
pub struct LocalBundle {
    pub bundle_js: PathBuf,
    pub slug: String,
}

/// Resolve the bundle for `ds_slug` in `workspace_id`, or say why not.
pub fn locate(workspace_id: &str, ds_slug: &str) -> Result<LocalBundle, String> {
    let entries = registry::for_workspace(workspace_id)
        .map_err(|e| format!("reading the local design-system registry: {e}"))?;
    let entry = entries.iter().find(|e| e.slug == ds_slug).ok_or_else(|| {
        format!(
            "design system `{ds_slug}` is not registered on this machine, so there is no \
             local build to render against. Add it with \
             `statecraft design-system add <folder> --manifest statecraft.yaml`."
        )
    })?;

    // The scratch lives under `install.installCwd` when the manifest sets one,
    // which is the ordinary shape for a monorepo subpackage. Reading the
    // manifest is the only way to know; assuming the repo root is wrong for
    // every design system that lives in a workspace package.
    let manifest_abs = entry.manifest_abs().ok_or_else(|| {
        format!(
            "the registration for `{ds_slug}` does not say where its statecraft.yaml is. \
             Run `statecraft design-system add {} --manifest statecraft.yaml` to add it again.",
            entry.repo_root.display()
        )
    })?;
    let manifest = load_manifest(&manifest_abs)
        .map_err(|e| format!("loading manifest {}: {e}", manifest_abs.display()))?;

    let manifest_dir: &Path = manifest_abs.parent().unwrap_or(&entry.repo_root);
    let scratch = scratch_dir_for(
        manifest_dir,
        manifest.install.install_cwd.as_deref(),
        ds_slug,
        LIVE_SCRATCH_DIR,
    );
    Ok(LocalBundle {
        // The build moves its results out of the repo.
        bundle_js: kept_live_build_dir(&scratch).join("dist").join("bundle.js"),
        slug: ds_slug.to_string(),
    })
}
