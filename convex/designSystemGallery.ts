// The Template Gallery: browsing, previewing and installing the built-in design
// systems.
//
// These functions live apart from `convex/designSystems.ts` because they are
// the only ones that need `builtinDesignSystems.ts`, and that module carries
// 1.58 MB of YAML across 32 registered templates. Convex evaluates a module's
// whole import graph before the first handler in it runs, and counts that
// against the 1 s budget. While these two sets of functions shared a file,
// every `designSystems:*` query paid the corpus's load cost on every cold
// isolate: `listForWorkspace` timed out, and `listMetaForWorkspace` logged
// 846 ms while reading ~30 KB of rows.
//
// The calls here are one-shot and user-initiated (browse the gallery, install a
// template, create a project) rather than reactive subscriptions, so they are
// the right place for that weight. Keep it that way: nothing in this file should
// be imported by `designSystems.ts`.

import { v } from '../server/runtime/values';

import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import { hasMembership, requireMembership, requireMembershipForUser } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { deleteMemberBuildFailures } from './lib/memberBuildFailures';
import {
  deleteDesignSystemBody,
  readDesignSystemBody,
  writeDesignSystemBody,
} from './lib/designSystemBodies';
import { dateStamp, findBySlug, slugify } from './lib/designSystemNaming';
import { GALLERY_TEMPLATES, findTemplate } from './builtinDesignSystems';
import { GALLERY_DISPLAY_META } from './builtinGalleryMeta.generated';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';

/**
 * Install a built-in template into a workspace as an ordinary, self-owned
 * design system row.
 *
 * An install is a plain clone: a fresh row with its own `_id`, no
 * `builtinKey`, resolved uniformly by id everywhere (editor, CLI, tray).
 * Built-ins used to be tracked "reference" rows carrying a `builtinKey` and
 * auto-reconciled to the source YAML on every workspace load, which meant the
 * editor keyed adapters by `builtinKey` rather than the row id, so
 * CLI-created projects (which store the row `_id`) rendered them as
 * `<id> (not found)` (issue #157).
 *
 * The trade-off is that a clone never auto-updates: it is frozen at install
 * time, so the name carries a month/year stamp (e.g. "Material UI (Jun 2026)")
 * to surface the snapshot date. Each install produces a new dated copy;
 * re-installing in the same month yields a `-2`/`-3` slug suffix.
 *
 * Shared between the user-facing `installFromGallery` mutation and
 * `ensureBuiltinInstalled` (the onboarding window's find-or-create path).
 */
async function installBuiltinTemplate(
  ctx: MutationCtx,
  workspaceId: Id<'workspaces'>,
  key: string,
  createdBy: Id<'users'>,
): Promise<{ _id: Id<'designSystems'>; slug: string; alreadyInstalled: boolean }> {
  const template = findTemplate(key);
  if (!template) {
    throwAppError('NOT_FOUND', { resource: 'design-system-template', message: `Unknown built-in template "${key}"` });
  }
  const now = Date.now();
  const stampedName = `${template.name} (${dateStamp(now)})`;

  // Slug-collision loop so a workspace can hold multiple dated copies of the
  // same template (e.g. one installed in May, another in June).
  const baseSlug = slugify(stampedName);
  let slug = baseSlug;
  let n = 1;
  while (await findBySlug(ctx, workspaceId, slug)) {
    n += 1;
    slug = `${baseSlug}-${n}`;
  }

  const _id = await ctx.db.insert('designSystems', {
    workspaceId,
    name: stampedName,
    slug,
    createdBy,
    updatedAt: now,
    // Provenance only: records that this row is a dated clone of gallery
    // template `key`. `builtinKey` stays unset (installs resolve by row id,
    // issue #157); this is read solely by the new-project picker to classify
    // clones vs honest imports of the same name (issue #182).
    installedFromBuiltinKey: key,
  });
  await writeDesignSystemBody(ctx, _id, { yaml: template.yaml });
  return { _id, slug, alreadyInstalled: false };
}

export { installBuiltinTemplate };

/**
 * List every gallery template for the Template Gallery UI. Each install
 * produces a fresh, self-owned dated clone (see `installBuiltinTemplate`),
 * so there's no "already installed" state to track, and every entry always
 * renders an "Install" button. `installed` is retained as `false` for a
 * stable client contract.
 *
 * The full `yaml` is intentionally omitted, because the browser only needs
 * display meta and shipping 32 full YAML docs on every workspace load is
 * wasteful. Instead each template's `GALLERY_DISPLAY_META` (framework /
 * load-kind / component + token counts / palette, precomputed at build time by
 * `scripts/generate-gallery-meta.ts`) is spread in so the gallery UI can
 * differentiate systems without the bundle. The full YAML lands in the
 * workspace only after `installFromGallery`.
 */
export const listGallery = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    // Degrade to empty for non-members rather than throw (see `hasMembership`).
    if (!(await hasMembership(ctx, workspaceId))) return [];
    return GALLERY_TEMPLATES.map((t) => ({
      key: t.key,
      name: t.name,
      description: t.description ?? '',
      group: t.group ?? 'Other',
      installed: false,
      ...GALLERY_DISPLAY_META[t.key],
    }));
  },
});

/**
 * A single gallery template's full record, including the `yaml` body, for the
 * template preview page (`DesignSystemGalleryDetailRoute`), which resolves the
 * adapter client-side to render a live preview + token/catalog view without
 * installing. Membership-gated; returns null for non-members or unknown keys.
 */
export const getGalleryTemplate = query({
  args: { workspaceId: v.id('workspaces'), key: v.string() },
  handler: async (ctx, { workspaceId, key }) => {
    if (!(await hasMembership(ctx, workspaceId))) return null;
    const t = findTemplate(key);
    if (!t) return null;
    return {
      key: t.key,
      name: t.name,
      yaml: t.yaml,
      description: t.description ?? '',
      group: t.group ?? 'Other',
      ...GALLERY_DISPLAY_META[t.key],
    };
  },
});

/**
 * Install a gallery template into the workspace as an ordinary dated clone.
 * Each call produces a new row (no de-duplication); see
 * `installBuiltinTemplate`. Rejects unknown keys.
 */
export const installFromGallery = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    key: v.string(),
  },
  handler: async (ctx, { workspaceId, key }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');
    return installBuiltinTemplate(ctx, workspaceId, key, member.userId);
  },
});

/**
 * Find-or-create a built-in design system in a workspace, returning its row id.
 * Unlike `installFromGallery` (which always clones a fresh dated copy), this
 * reuses an existing pristine clone of the same template so the new-project
 * onboarding flow doesn't pile up duplicate rows. Every "New project" needs a
 * Plain HTML row, for instance, but a workspace should accumulate only one.
 *
 * De-dup keys on an exact `yaml` match, which means "an unmodified clone of
 * the current template already exists". A user-edited copy (yaml differs) is
 * correctly not reused; a template that changed across releases falls through
 * to a fresh clone. The scan runs once per onboarding action rather than on a
 * per-render hot path, so reading the workspace's DS rows is cheap enough.
 * Built-ins are resolved by row id everywhere (issue #157), so a project
 * stores the returned `_id` rather than the bare key.
 */
export const ensureBuiltinInstalled = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    key: v.string(),
  },
  handler: async (ctx, { workspaceId, key }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');
    const template = findTemplate(key);
    if (!template) {
      throwAppError('NOT_FOUND', {
        resource: 'design-system-template',
        message: `Unknown built-in template "${key}"`,
      });
    }
    const rows = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    // Body reads are per-row, so narrow by the cheap row-level discriminators
    // first. This runs on install, but there is no reason to fetch a manifest
    // for a row that can't match anyway.
    let existing: Doc<'designSystems'> | undefined;
    for (const r of rows) {
      if (r.prReviewRunId !== undefined) continue;
      const body = await readDesignSystemBody(ctx, r);
      if (body.yaml === template.yaml) {
        existing = r;
        break;
      }
    }
    if (existing) {
      return { _id: existing._id, slug: existing.slug, alreadyInstalled: true };
    }
    return installBuiltinTemplate(ctx, workspaceId, key, member.userId);
  },
});

/**
 * Remove a gallery-installed design system from the workspace. Regular
 * `remove` rejects anything with a builtinKey; this variant clears the
 * builtin flag first, then deletes. Blocked if any project still
 * references the row, same as the regular delete path.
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

// MCP endpoint (ChatGPT plugin): the gallery for a user with no design system
// yet, and the same install for a user known from an OAuth token rather than a
// Convex Auth session. Same gates as `installFromGallery`.
export const _listGalleryForMcp = internalQuery({
  args: {},
  handler: async () =>
    GALLERY_TEMPLATES.map((t) => ({
      key: t.key,
      name: t.name,
      description: t.description ?? '',
      framework: GALLERY_DISPLAY_META[t.key]?.framework ?? 'react',
    })),
});

export const _installForUser = internalMutation({
  args: { userId: v.id('users'), workspaceId: v.id('workspaces'), key: v.string() },
  handler: async (ctx, { userId, workspaceId, key }) => {
    await requireMembershipForUser(ctx, workspaceId, userId, 'editor');
    return installBuiltinTemplate(ctx, workspaceId, key, userId);
  },
});
