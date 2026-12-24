// Plain HTML, the one design system that ships with Statecraft, and the
// uninstall for older rows that carry a `builtinKey`.

import { v } from '../server/runtime/values';

import { mutation } from './_generated/server';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { deleteMemberBuildFailures } from './lib/memberBuildFailures';
import {
  deleteDesignSystemBody,
  readDesignSystemBody,
  writeDesignSystemBody,
} from './lib/designSystemBodies';
import { dateStamp, findBySlug, slugify } from './lib/designSystemNaming';
import { PLAIN_HTML_YAML } from './builtin/plainHtml';

/**
 * Find or create the workspace's Plain HTML design system and return its row.
 *
 * An unmodified copy is reused, matched on its exact YAML. An edited copy is
 * left alone and a new one is created. The new row is an ordinary design
 * system with its own id, and its name carries the month it was added.
 */
export const ensurePlainHtml = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');
    const rows = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    for (const row of rows) {
      if (row.prReviewRunId !== undefined) continue;
      const body = await readDesignSystemBody(ctx, row);
      if (body.yaml === PLAIN_HTML_YAML) {
        return { _id: row._id, slug: row.slug, alreadyInstalled: true };
      }
    }

    const now = Date.now();
    const name = `Plain HTML (${dateStamp(now)})`;
    const baseSlug = slugify(name);
    let slug = baseSlug;
    for (let n = 2; await findBySlug(ctx, workspaceId, slug); n += 1) {
      slug = `${baseSlug}-${n}`;
    }
    const _id = await ctx.db.insert('designSystems', {
      workspaceId,
      name,
      slug,
      createdBy: member.userId,
      updatedAt: now,
      // Provenance only. The new-project picker uses it to leave this row out
      // of the design systems the user imported.
      installedFromBuiltinKey: 'plain-html',
    });
    await writeDesignSystemBody(ctx, _id, { yaml: PLAIN_HTML_YAML });
    return { _id, slug, alreadyInstalled: false };
  },
});

/**
 * Remove a design system that carries a `builtinKey`, which the regular
 * `remove` rejects. Blocked while any project still references the row.
 */
export const uninstallGalleryEntry = mutation({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    await requireMembership(ctx, row.workspaceId, 'editor');

    if (!row.builtinKey) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'user-authored-uninstall' });
    }

    // includes-trash: Trash still uses these.
    const projects = await ctx.db
      .query('projects')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', row.workspaceId))
      .collect();
    const referencing = projects.filter((p) => p.designSystemId === designSystemId);
    if (referencing.length > 0) {
      const names = referencing
        .slice(0, 3)
        .map((p) => `"${p.name}"`)
        .join(', ');
      const suffix = referencing.length > 3 ? ` and ${referencing.length - 3} more` : '';
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'in-use-uninstall',
        message: `Still used by ${referencing.length} project${referencing.length === 1 ? '' : 's'}: ${names}${suffix}.`,
      });
    }

    await deleteDesignSystemBody(ctx, designSystemId);
    await deleteMemberBuildFailures(ctx, designSystemId);
    await ctx.db.delete(designSystemId);
  },
});
