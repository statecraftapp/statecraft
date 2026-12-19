import { v } from '../server/runtime/values';
import { bundlePeerUrls } from './lib/bundlePeers';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { readYjsBytesByIds, readYjsMetasForProject } from './lib/yjsLog';
import { query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';

// Public queries for the unauthenticated play viewer served from
// `play.{domain}`. Every public-facing entry point is keyed on `shareSlug`,
// a high-entropy opaque identifier per project that is distinct from the
// Convex `projects` row id. The editor URL bar contains the row id; play
// URLs only contain the share slug; the row id is never accepted here and
// never echoed in any response shape. So a screenshot of the editor URL is
// not also a working play URL, and a leaked play URL hands out no internal
// database key.
//
// Posture is still obscurity-based: anyone with a valid share slug can
// read, no auth, no rate limit beyond Convex defaults. Don't add anything
// sensitive without re-evaluating that posture.

async function resolveProjectBySlug(
  ctx: QueryCtx,
  shareSlug: string,
): Promise<Doc<'projects'> | null> {
  // Empty / placeholder slugs (e.g. unbackfilled rows pre-migration) must not
  // resolve. `.unique()` returns the first match on the index; gate explicitly
  // so the empty-string slot can't double as a wildcard.
  if (!shareSlug) return null;
  const project = await ctx.db
    .query('projects')
    .withIndex('by_share_slug', (q) => q.eq('shareSlug', shareSlug))
    .unique();
  if (!project) return null;
  // Component projects are never publicly playable (issue #164, decision 3).
  // They are a design system's uncommitted internals, and Play is for sharing
  // finished work. Enforced here rather than only by withholding `shareSlug` at
  // mint time, because every public entry point resolves through this one
  // chokepoint, so a future mint path that forgets cannot quietly publish a
  // workspace's pending edits.
  if (project.source === 'component-import') return null;
  return project;
}

// Single bundled resolver used by the play viewer on page load. Returns
// everything needed to render (project metadata plus the project's design
// system payload) without ever naming a Convex row id on the wire. The
// editor's `designSystemId` field (which can be a Convex DS row id or a
// stable built-in key like `shadcn`) is consumed server-side and never
// echoed back; instead the response carries `designSystem.builtinKey`
// (when applicable) and lets the client mint a play-local adapter id from
// the share slug.
export const getProjectByShareSlug = query({
  args: { shareSlug: v.string() },
  handler: async (ctx, { shareSlug }) => {
    const project = await resolveProjectBySlug(ctx, shareSlug);
    if (!project) return null;

    const dsRef = project.designSystemId;
    let dsRow: Doc<'designSystems'> | null = null;
    try {
      dsRow = await ctx.db.get(dsRef as Id<'designSystems'>);
    } catch {
      dsRow = null;
    }
    if (!dsRow) {
      dsRow = await ctx.db
        .query('designSystems')
        .withIndex('by_workspace_builtin', (q) =>
          q
            .eq('workspaceId', project.workspaceId)
            .eq('builtinKey', dsRef),
        )
        .unique();
    }
    // Cross-workspace guard: a Convex DS id from another workspace must not
    // resolve, even if the play caller managed to seed `designSystemId` with
    // it. (Today that's only possible via the editor, but the rule keeps the
    // play surface defensible against schema drift.)
    if (dsRow && dsRow.workspaceId !== project.workspaceId) dsRow = null;

    // Multi-asset (code-split / Web Worker) bundle, resolved exactly as
    // `designSystems.getBundleUrls` does it. Without this branch the play
    // viewer falls through to `bundleStorageId`, the single-file field, and
    // a code-splitting design system renders a blank frame with
    // "Failed to fetch dynamically imported module". Every Element Plus /
    // Vuetify / Nuxt design system code-splits, so that covered most of them.
    // It stayed invisible because the editor uses `getBundleUrls` and only the
    // public play surface took the legacy path.
    //
    // Safe to serve unauthenticated: `/api/ds-assets/` is deliberately open
    // (see `convex/http.ts`; the content hash is the capability, because a
    // cross-origin module worker cannot carry a Convex session), which is the
    // same threat model as the signed storage URL this replaces.
    let bundleJsUrl: string | null = null;
    let bundleCssUrl: string | null = null;
    let bundlePeers: Record<string, string> = {};
    if (dsRow && dsRow.bundleContentHash && dsRow.bundleEntryPath) {
      const base = (
        process.env.DS_ASSET_BASE_URL ??
        process.env.CONVEX_SITE_URL ??
        ''
      ).replace(/\/+$/, '');
      const assetUrl = (p: string) =>
        `${base}/api/ds-assets/${dsRow!._id}/${dsRow!.bundleContentHash}/${p}`;
      const hasCss = (dsRow.bundleAssets ?? []).some((a) => a.path === 'bundle.css');
      bundleJsUrl = assetUrl(dsRow.bundleEntryPath);
      bundleCssUrl = hasCss ? assetUrl('bundle.css') : null;
      bundlePeers = bundlePeerUrls(dsRow.bundleAssets ?? [], assetUrl);
    } else {
      bundleJsUrl =
        dsRow && dsRow.bundleStorageId
          ? await ctx.storage.getUrl(dsRow.bundleStorageId)
          : null;
      bundleCssUrl =
        dsRow && dsRow.bundleCssStorageId
          ? await ctx.storage.getUrl(dsRow.bundleCssStorageId)
          : null;
    }

    return {
      // Project payload. No `_id`: the play client never needs the Convex
      // row id, and including it would re-leak what the share slug exists to
      // hide. `slug` is workspace-local human text (e.g. "checkout-flow")
      // and is intentionally retained for downstream display.
      project: {
        slug: project.slug,
        name: project.name,
        goal: project.goal,
        // Falls back to legacy `constraints` (see schema comment).
        description: project.description ?? project.constraints ?? '',
        version: project.version,
        framework: project.framework ?? 'react',
      },
      // Design system payload. No `_id` and no `slug`: the client uses the
      // share slug to mint a stable, play-local adapter id (see
      // `usePublicPlayData.ts`). Built-in DSes still expose `builtinKey`
      // because that value is already public-by-construction (it lives in
      // the open-source resolver code).
      designSystem: dsRow
        ? {
            name: dsRow.name,
            yaml: (await readDesignSystemBody(ctx, dsRow)).yaml,
            builtinKey: dsRow.builtinKey ?? null,
            // The resolver needs this to decide between the React parent-realm
            // import path and the Vue iframe-load adapter branch
            // (`src/adapters/resolver.ts:1155,1229`). Without it the default
            // 'react' silently mis-routes Vue DSes, so `vueIframeLoad` is
            // missing on the adapter and the Vue iframe never loads the
            // bundle.
            framework: dsRow.framework ?? 'react',
            bundleJsUrl,
            bundleCssUrl,
            // The published bundle only. A dev server's link would let anyone
            // with this share link read the repository's source files.
            bundlePeers,
          }
        : null,
    };
  },
});

// yjs update metas for the project that owns `shareSlug`. The viewer
// replays these client-side via `yDocToProject` because `projects.body` is
// only checkpointed on state/transition count changes — code edits made
// after the last checkpoint live only in the update log.
//
// CAVEAT (pre-existing, documented in `.claude/docs/play.md`): the yjs
// update bytes themselves embed `author` / `createdBy` user ids on
// comments and sticky notes, plus the project's raw `designSystemId`. The
// play renderer doesn't surface any of that, but the bytes do reach the
// client. Closing that requires redacting CRDT updates server-side and is
// out of scope for the share-slug change.
export const listYjsIds = query({
  args: { shareSlug: v.string() },
  handler: async (ctx, { shareSlug }) => {
    const project = await resolveProjectBySlug(ctx, shareSlug);
    if (!project) return [];
    // Metadata only. The bytes live in `yjsUpdateBodies` (issue #266), so this
    // reads ~150 bytes per row instead of the project's whole history.
    const metas = await readYjsMetasForProject(ctx, project._id);
    return metas.map((m) => ({
      _id: m._id,
      _creationTime: m._creationTime,
      clientId: m.clientId,
      kind: m.kind,
    }));
  },
});

export const getYjsBytes = query({
  args: {
    shareSlug: v.string(),
    ids: v.array(v.id('yjsUpdates')),
  },
  handler: async (ctx, { shareSlug, ids }) => {
    const project = await resolveProjectBySlug(ctx, shareSlug);
    if (!project) return [];
    // The filter enforces that every requested update id actually belongs to
    // the project this share slug resolves to. Without it, a caller could pass
    // any valid `yjsUpdates._id` (guessed or cross-leaked from a different play
    // surface) and pull bytes for unrelated projects. The read budget is the
    // shared one in `lib/yjsLog`; the play client chunks its id list, so it
    // never actually truncates in practice.
    return await readYjsBytesByIds(ctx, ids, (row) => row.projectId === project._id);
  },
});
