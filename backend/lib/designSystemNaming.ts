// Naming + slug helpers shared by `backend/designSystems.ts` and
// `backend/designSystemGallery.ts`.
//
// They live here so `designSystemGallery.ts` can use them without importing
// `designSystems.ts`.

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
