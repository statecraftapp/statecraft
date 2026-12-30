// The YAML bodies of a design system, held in `designSystemBodies` rather than
// on the `designSystems` row itself.
//
// Why the split: the three YAML fields were 85-92% of a `designSystems`
// document (~97 KB/row measured on dev), and `listForWorkspace`'s `.collect()`
// materialises whole documents before its `.map()` projection drops them. Every
// reactive re-fire of the workspace DS list therefore read every body of every
// row, ~1.5 MB per execution in a 33-row workspace, which blew Backend's 1s
// query budget. Trimming the projection alone could not fix that; the bytes had
// to leave the row.
//
// Every write goes through `writeDesignSystemBody`. There are ~16 sites that
// set `yaml` (10 inserts + 6 patches across designSystems / designSystemImports
// / prReviewRuns / designSystemPreviewRuns / exportRuns). A site that updates
// the row but not the body would serve stale config with no error, surfacing as
// a design system rendering an old scope, far from the cause. One helper keeps
// that from drifting.

import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';

export type DesignSystemBody = {
  yaml: string;
  manifestYaml?: string;
  generatedStatecraftYaml?: string;
};

/**
 * Upsert the body row for a design system.
 *
 * Pass only the fields you are changing. `manifestYaml` /
 * `generatedStatecraftYaml` are three-state: absent leaves the stored value
 * alone, an explicit `undefined` is indistinguishable from absent in JS and so
 * also leaves it alone. Pass `null` to clear one. This mirrors how the call
 * sites already spread them conditionally (`...(manifestYaml !== undefined ? {
 * manifestYaml } : {})`), so wiring a site through here is a straight swap.
 */
export async function writeDesignSystemBody(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
  body: {
    yaml?: string;
    manifestYaml?: string | null;
    generatedStatecraftYaml?: string | null;
  },
): Promise<void> {
  const existing = await ctx.db
    .query('designSystemBodies')
    .withIndex('by_design_system', (q) => q.eq('designSystemId', designSystemId))
    .unique();

  const resolve = (
    next: string | null | undefined,
    prev: string | undefined,
  ): string | undefined => {
    if (next === null) return undefined;
    if (next === undefined) return prev;
    return next;
  };

  const manifestYaml = resolve(body.manifestYaml, existing?.manifestYaml);
  const generatedStatecraftYaml = resolve(
    body.generatedStatecraftYaml,
    existing?.generatedStatecraftYaml,
  );

  if (existing) {
    await ctx.db.patch(existing._id, {
      ...(body.yaml !== undefined ? { yaml: body.yaml } : {}),
      manifestYaml,
      generatedStatecraftYaml,
    });
    return;
  }

  // No body row yet, so this is a fresh design system. `yaml` is required on
  // the table, so fall back to the empty string rather than refusing to write:
  // a caller patching only `manifestYaml` before any `yaml` was set must not
  // throw.
  await ctx.db.insert('designSystemBodies', {
    designSystemId,
    yaml: body.yaml ?? '',
    manifestYaml,
    generatedStatecraftYaml,
  });
}

/**
 * Read a design system's bodies.
 *
 * Returns empty rather than throwing when no body row exists. That case is not
 * expected, since the backfill covered every row and every write path creates
 * one. A design system whose manifest briefly reads as empty degrades to
 * "renders nothing", whereas a throw here would take down the whole workspace
 * DS list.
 */
export async function readDesignSystemBody(
  ctx: QueryCtx,
  row: Doc<'designSystems'>,
): Promise<DesignSystemBody> {
  const body = await ctx.db
    .query('designSystemBodies')
    .withIndex('by_design_system', (q) => q.eq('designSystemId', row._id))
    .unique();
  return {
    yaml: body?.yaml ?? '',
    manifestYaml: body?.manifestYaml,
    generatedStatecraftYaml: body?.generatedStatecraftYaml,
  };
}

/**
 * Batched sibling of `readDesignSystemBody`: one indexed read per id and no
 * per-row `designSystems` fetch, for callers that already hold the rows.
 */
export async function readDesignSystemBodies(
  ctx: QueryCtx,
  rows: Doc<'designSystems'>[],
): Promise<Map<Id<'designSystems'>, DesignSystemBody>> {
  const out = new Map<Id<'designSystems'>, DesignSystemBody>();
  for (const row of rows) {
    out.set(row._id, await readDesignSystemBody(ctx, row));
  }
  return out;
}

/**
 * Delete the body row. Called from `designSystems.remove`'s cascade. Without
 * it an orphaned body would outlive its design system forever, the class of
 * leak this table exists to stop.
 */
export async function deleteDesignSystemBody(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
): Promise<void> {
  const existing = await ctx.db
    .query('designSystemBodies')
    .withIndex('by_design_system', (q) => q.eq('designSystemId', designSystemId))
    .unique();
  if (existing) await ctx.db.delete(existing._id);
}

/**
 * Delete every `_storage` blob referenced by a `designSystems` row
 * (`bundleStorageId`, `bundleCssStorageId`, and `bundleAssets[].storageId`).
 * Best-effort and deduplicated so callers never leak multi-asset bundles.
 */
export async function deleteDesignSystemBundleBlobs(
  ctx: MutationCtx,
  row: Pick<Doc<'designSystems'>, 'bundleStorageId' | 'bundleCssStorageId' | 'bundleAssets'>,
): Promise<void> {
  const seen = new Set<Id<'_storage'>>();
  const ids: Array<Id<'_storage'> | undefined> = [
    row.bundleStorageId,
    row.bundleCssStorageId,
    ...(row.bundleAssets ?? []).map((a) => a.storageId),
  ];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    try {
      await ctx.storage.delete(id);
    } catch {
      // Already gone, ignore.
    }
  }
}
