// Naming + slug helpers shared by `convex/designSystems.ts` and
// `convex/designSystemGallery.ts`.
//
// They live here rather than in `designSystems.ts` so the gallery module, which
// carries the 1.58 MB built-in YAML corpus in its bundle, does not have to
// import the hot module to reach them. The split exists to keep the two
// function modules' dependency graphs disjoint; see `convex/lib/galleryMeta.ts`.

import type { Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const MONTH_ABBR = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

// Month/year stamp for cloned built-in names, e.g. "Jun 2026". Built-ins are
// installed as ordinary, frozen copies (no auto-update), so the stamp makes
// the snapshot date visible in the picker and sync folder. UTC so the label
// is deterministic regardless of where the mutation runs.
export function dateStamp(now: number): string {
  const d = new Date(now);
  return `${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export async function findBySlug(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
  slug: string,
) {
  return ctx.db
    .query('designSystems')
    .withIndex('by_workspace_slug', (q) =>
      q.eq('workspaceId', workspaceId).eq('slug', slug),
    )
    .unique();
}
