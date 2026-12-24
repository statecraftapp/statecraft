import { v } from '../server/runtime/values';
import * as Y from 'yjs';
import { internalMutation, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import { auth } from './auth';
import { requireMembership, requireMembershipForUser } from './workspaces';
import { throwAppError } from './lib/appErrors';
import { requireSyncVersion, syncVersionArg } from './lib/syncVersion';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { seedYDocFromProject, type Project as YjsProject } from './yjsSchema';
import { moveProjectsToTrash } from './lib/trash';
import {
  appendYjsRow,
  deleteYjsMetasForProject,
  hasYjsRows,
  loadProjectDoc,
  stateVectorOf,
} from './lib/yjsLog';
import { getLiveProject, liveProjectsIn } from './lib/liveProject';

// Parse a project body JSON string into its Home-list summary counts. Tolerant
// of malformed/empty bodies (returns zeros) and never throws.
export function summarizeBody(body: string): {
  statesCount: number;
  transitionsCount: number;
} {
  try {
    const parsed = JSON.parse(body) as {
      states?: unknown[];
      transitions?: unknown[];
    };
    return {
      statesCount: parsed.states?.length ?? 0,
      transitionsCount: parsed.transitions?.length ?? 0,
    };
  } catch {
    return { statesCount: 0, transitionsCount: 0 };
  }
}

// Read the project description with a fallback to the legacy `constraints`
// field. The two coexist on disk during the migration window; once
// `migrateConstraintsToDescription` has run on the deployment, every row has
// `description` set and `constraints` removed, and this fallback becomes a
// no-op.
function readDescription(row: { description?: string; constraints?: string }): string {
  return row.description ?? row.constraints ?? '';
}

// Encode initial content JSON into the canonical Y.Doc projection and insert it
// as a `kind:'snapshot'` row in `yjsUpdates`. Single source of truth for seeding
// a project's collaborative log, shared by `create`, `rebaseFramework`,
// `seedYjsFromBodyIfEmpty`, and the journey-import mint/seed path. Mirrors the
// browser-side seed encoder (`seedYDocFromProject`) so the resulting bytes are
// byte-identical regardless of who seeds. The content is parsed tolerantly: a
// malformed / empty string produces an empty (but valid) snapshot. Callers own
// the empty-log guard; this always inserts.
export async function insertSeedSnapshotRow(
  ctx: MutationCtx,
  row: Doc<'projects'>,
  body: string,
  clientId: string,
): Promise<void> {
  type ParsedBody = Partial<
    Pick<YjsProject, 'states' | 'transitions' | 'snapshots' | 'comments' | 'stickyNotes'>
  >;
  let parsed: ParsedBody = {};
  try {
    parsed = JSON.parse(body) as ParsedBody;
  } catch {
    // Body wasn't JSON, so leave it empty; the encoder emits an empty doc
    // rather than throwing. A non-empty log is still guaranteed.
  }
  const project: YjsProject = {
    id: row._id,
    slug: row.slug,
    name: row.name,
    goal: row.goal,
    description: row.description ?? row.constraints ?? '',
    designSystemId: row.designSystemId,
    shareSlug: row.shareSlug,
    version: row.version,
    framework: row.framework ?? 'react',
    states: parsed.states ?? [],
    transitions: parsed.transitions ?? [],
    snapshots: parsed.snapshots ?? [],
    comments: parsed.comments ?? [],
    stickyNotes: parsed.stickyNotes ?? [],
  };
  const doc = new Y.Doc();
  seedYDocFromProject(doc, project);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  await appendYjsRow(ctx, {
    projectId: row._id,
    clientId,
    bytes: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
    kind: 'snapshot',
  });
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// True while a project still carries its onboarding default name ("Untitled
// project", or "Untitled project N" for the deduped 2nd/3rd/…; see
// `nextUntitledName` in ProjectContext.tsx). The `update` mutation keeps the
// slug tracking the name while this holds, so the on-disk sync folder follows
// the first real rename; once the name is "real" the slug is pinned. This keeps
// the sync folder from filling with `untitled-project*` directories.
export function isDefaultProjectName(name: string): boolean {
  return /^Untitled project( \d+)?$/.test(name.trim());
}

export async function findAvailableProjectSlug(
  ctx: MutationCtx,
  workspaceId: Id<'workspaces'>,
  base: string,
): Promise<string> {
  const stem = base || 'project';
  let candidate = stem;
  let counter = 2;
  while (true) {
    // includes-trash: the name stays reserved for a restore.
    const existing = await ctx.db
      .query('projects')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', workspaceId).eq('slug', candidate),
      )
      .unique();
    if (!existing) return candidate;
    candidate = `${stem}-${counter++}`;
  }
}

// 22-char base62 from 128 random bits. Used as the opaque public identifier
// for the play viewer (`play.{domain}/p/<shareSlug>/s/<stateId>`); see the
// `shareSlug` field comment in `schema.ts` for why this exists. Collisions at
// 128 bits are astronomically unlikely, but `mintUniqueShareSlug` retries
// against the `by_share_slug` index just in case.
const SHARE_SLUG_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function generateShareSlug(): string {
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += SHARE_SLUG_ALPHABET[bytes[i] % SHARE_SLUG_ALPHABET.length];
  }
  return out;
}

export async function mintUniqueShareSlug(ctx: MutationCtx): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateShareSlug();
    // includes-trash: the name stays reserved for a restore.
    const clash = await ctx.db
      .query('projects')
      .withIndex('by_share_slug', (q) => q.eq('shareSlug', candidate))
      .unique();
    if (!clash) return candidate;
  }
  // 128-bit space plus 8 retries: reaching here means crypto.getRandomValues
  // is broken, not bad luck. Surface loudly rather than silently re-using.
  throwAppError('INTERNAL', { message: 'Failed to mint a unique shareSlug after 8 attempts' });
}

/**
 * Resolve a `designSystemId` (Backend row id, or a builtin's `builtinKey`) to its
 * DS row within `workspaceId`, then assert the requested project `framework`
 * matches the DS's framework. Shared by `create`, `update`, and
 * `rebaseFramework` so the cross-framework guard never drifts.
 *
 * A React project cannot be bound to a Vue design system (or vice versa): the
 * canvas iframe runtime is framework-specific and so are the state-source AST
 * utils. `normalizeId` returns the id when the string is a valid designSystems
 * row id, null otherwise; non-id strings fall through to the `builtinKey` lookup
 * (the editor uses an adapter's `builtinKey`, e.g. `plain-html`, as the
 * designSystemId for catalog/builtin rows). Returns the resolved DS row.
 */
async function resolveDsAndAssertFramework(
  ctx: MutationCtx,
  workspaceId: Id<'workspaces'>,
  designSystemId: string,
  framework: 'react' | 'vue',
): Promise<Doc<'designSystems'>> {
  let ds: Doc<'designSystems'> | null = null;
  const normalizedId = ctx.db.normalizeId('designSystems', designSystemId);
  if (normalizedId) {
    ds = await ctx.db.get(normalizedId);
  } else {
    ds = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_builtin', (q) =>
        q.eq('workspaceId', workspaceId).eq('builtinKey', designSystemId),
      )
      .first();
  }
  if (!ds) {
    throwAppError('NOT_FOUND', { resource: 'design-system' });
  }
  if (ds.workspaceId !== workspaceId) {
    throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
  }
  const dsFramework = ds.framework ?? 'react';
  if (dsFramework !== framework) {
    throwAppError('VALIDATION', {
      resource: 'project',
      hint: 'framework-mismatch',
      message: `Cannot bind a ${framework} project to a ${dsFramework} design system.`,
    });
  }
  return ds;
}

export const listForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    // Null rather than throw: ProjectProvider subscribes to this at the router
    // root, so a caller who's been removed (or whose workspace was deleted)
    // would otherwise hit the Backend error overlay before the workspace gate
    // can render.
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const member = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace_user', (q) =>
        q.eq('workspaceId', workspaceId).eq('userId', userId),
      )
      .unique();
    if (!member) return null;
    const rows = await liveProjectsIn(ctx, workspaceId);
    return rows.map((r) => ({
      _id: r._id,
      slug: r.slug,
      name: r.name,
      goal: r.goal,
      description: readDescription(r),
      designSystemId: r.designSystemId,
      version: r.version,
      updatedAt: r.updatedAt,
      createdBy: r.createdBy,
      framework: r.framework ?? 'react',
      shareSlug: r.shareSlug,
      source: r.source,
      prContext: r.prContext,
      // Component projects (issue #164) are flagged here rather than omitted.
      // They must stay in this list because `ProjectContext` also builds the
      // active project from it, so omitting them server-side would make a
      // component project impossible to open in the editor. Home excludes them
      // from its list and its search filter instead; see decision 3. Hiding them
      // from `listAllAccessible` would separately break the sync daemon.
      componentContext: r.componentContext,
      ...listCounts(r),
    }));
  },
});

// Home-list counts for a project row, read straight off the denormalized
// columns, never the body (issue #196). Every write path keeps these
// current: `create`, the editor checkpoint via `update`, `rebaseFramework`,
// each run table's `flushProjectBody`, and `yjsUpdates.append` for the
// daemon (issue #288 — the sync folder writes only the yjs log, so until it
// carried the counts a project with eight sync-authored states listed as
// one). The `?? 0` is defensive insurance for any un-backfilled row.
function listCounts(r: {
  statesCount?: number;
  transitionsCount?: number;
}): { statesCount: number; transitionsCount: number } {
  return {
    statesCount: r.statesCount ?? 0,
    transitionsCount: r.transitionsCount ?? 0,
  };
}

export const listAllAccessible = query({
  args: { syncVersion: syncVersionArg },
  handler: async (ctx, { syncVersion }) => {
    requireSyncVersion(syncVersion);
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const memberships = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    const workspaces = await Promise.all(
      memberships.map((m) => ctx.db.get(m.workspaceId)),
    );
    const slugByWorkspace = new Map<Id<'workspaces'>, string>();
    const nameByWorkspace = new Map<Id<'workspaces'>, string>();
    for (const ws of workspaces) {
      if (ws) {
        slugByWorkspace.set(ws._id, ws.slug);
        nameByWorkspace.set(ws._id, ws.name);
      }
    }
    const results = await Promise.all(
      memberships.map((m) => liveProjectsIn(ctx, m.workspaceId)),
    );
    return results.flat().map((r) => ({
      _id: r._id,
      workspaceId: r.workspaceId,
      workspaceSlug: slugByWorkspace.get(r.workspaceId) ?? 'workspace',
      workspaceName: nameByWorkspace.get(r.workspaceId) ?? 'Workspace',
      slug: r.slug,
      name: r.name,
      goal: r.goal,
      description: readDescription(r),
      designSystemId: r.designSystemId,
      version: r.version,
      updatedAt: r.updatedAt,
      createdBy: r.createdBy,
      framework: r.framework ?? 'react',
      shareSlug: r.shareSlug,
      source: r.source,
      prContext: r.prContext,
      // Deliberately included: this query is the sync daemon's only enumeration
      // path, and component projects are editable on disk by local coding
      // agents (decision 5). "Hidden from Home" must never become "hidden from
      // the daemon": the daemon's `ProjectSummary` ignores unknown fields, so
      // passing it through costs nothing.
      componentContext: r.componentContext,
      ...listCounts(r),
    }));
  },
});

export const get = query({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const row = await getLiveProject(ctx, projectId);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId);
    // The body is no longer read at bootstrap (issue #196); content comes from
    // the yjs log via `useProjectYDoc`. The one remaining caller
    // (`duplicateProjectFile`) reads only metadata off the row.
    return row;
  },
});

export type CreateProjectArgs = {
  workspaceId: Id<'workspaces'>;
  name: string;
  goal: string;
  description: string;
  designSystemId: string;
  body: string;
  framework?: 'react' | 'vue';
};

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    name: v.string(),
    goal: v.string(),
    description: v.string(),
    designSystemId: v.string(),
    body: v.string(),
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  },
  handler: async (ctx, args) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    return createProjectForUser(ctx, userId, args);
  },
});

// The body of `create` for a caller that has authenticated the user some other
// way: the MCP endpoint, which knows the user from an OAuth token rather than a
// Backend Auth session. Same gates (editor role, writable workspace, framework
// match) in the same order.
export async function createProjectForUser(
  ctx: MutationCtx,
  userId: Id<'users'>,
  args: CreateProjectArgs,
): Promise<{ _id: Id<'projects'>; slug: string; shareSlug: string }> {
    const member = await requireMembershipForUser(ctx, args.workspaceId, userId, 'editor');
    // Cross-framework guard (shared with `update`/`rebaseFramework`). A React
    // project cannot be bound to a Vue design system or vice versa: the canvas
    // iframe runtime and the state-source AST utils are framework-specific.
    // Both the editor UI and the CLI stamp framework explicitly at create time,
    // so the happy path always passes; this rejects the unhappy path loudly
    // rather than silently producing a broken row.
    const projectFramework = args.framework ?? 'react';
    await resolveDsAndAssertFramework(
      ctx,
      args.workspaceId,
      args.designSystemId,
      projectFramework,
    );
    const slug = await findAvailableProjectSlug(
      ctx,
      args.workspaceId,
      slugify(args.name),
    );
    const shareSlug = await mintUniqueShareSlug(ctx);
    const _id = await ctx.db.insert('projects', {
      workspaceId: args.workspaceId,
      slug,
      name: args.name,
      goal: args.goal,
      description: args.description,
      designSystemId: args.designSystemId,
      version: 1,
      // The body is not persisted (issue #196); the yjs log seeded below is the
      // single source of truth. The Home-list counts are set directly from the
      // initial content.
      ...summarizeBody(args.body),
      createdBy: member.userId,
      updatedAt: Date.now(),
      framework: projectFramework,
      shareSlug,
      // Provenance: distinguishes Home-page "Create" projects from
      // journey-import / PR-review machine-spawned ones in the editor.
      source: 'manual',
    });
    // Seed the collaborative log at creation (issue #196). Every project must
    // have a non-empty yjs log from the moment it exists, so no bootstrap
    // consumer ever has to fall back to the body, including a project that's
    // created then never opened in a browser. Re-read the row so the seed
    // carries the freshly-stamped slug / shareSlug / counts.
    // includes-trash: the row was just made or is being seeded.
    const seedRow = await ctx.db.get(_id);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, args.body, 'server:seed');
    return { _id, slug, shareSlug };
}

/**
 * Seed an empty-but-valid Y.js snapshot into the `yjsUpdates` table, but only
 * if the project hasn't been collaboratively materialised yet. Idempotent:
 * returns `{ seeded: false }` when an update already exists.
 *
 * Since issue #196 every project is seeded with a non-empty log at creation
 * (`projects.create`) and legacy rows were backfilled (`migrateSeedYjsLog`), so
 * this only fires for a genuinely empty-log project, for which an empty
 * snapshot is the correct self-heal (its content, if any, is the log, and the
 * body no longer exists). The name is retained because the daemon's
 * `SyncEngine::start` and the editor's cold-load self-heal call it by name; it
 * exists server-side because the daemon doesn't ship the TS yjs encoder.
 *
 * Auth: caller must be an editor of the project's workspace. The
 * daemon authenticates via its workspace JWT before issuing this
 * call.
 */
export const seedYjsFromBodyIfEmpty = mutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const row = await getLiveProject(ctx, projectId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (await hasYjsRows(ctx, projectId)) return { seeded: false };

    // `clientId: 'server:seed'` is a sentinel so log readers can distinguish a
    // daemon/server seed from a browser seed (which uses a per-tab nanoid). An
    // empty body encodes an empty (but valid) snapshot, the correct self-heal
    // for the only case this fires: a genuinely empty-log project.
    await insertSeedSnapshotRow(ctx, row, '', 'server:seed');
    return { seeded: true };
  },
});

export const update = mutation({
  args: {
    projectId: v.id('projects'),
    name: v.optional(v.string()),
    goal: v.optional(v.string()),
    description: v.optional(v.string()),
    designSystemId: v.optional(v.string()),
    version: v.optional(v.number()),
    // Denormalized Home-list counts. Since issue #196 the yjs log is the single
    // source of truth for a project's content, so the 60s editor checkpoint
    // sends just these two numbers (alongside the metadata) instead of the full
    // body; the counts are all the row needs to keep the Home summary fresh.
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  },
  handler: async (ctx, args) => {
    const row = await getLiveProject(ctx, args.projectId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    // When the design system or framework changes, re-run the cross-framework
    // guard against the effective pair (incoming arg falling back to the
    // stored value) so we never patch the row into a broken react/vue mismatch.
    if (args.designSystemId !== undefined || args.framework !== undefined) {
      await resolveDsAndAssertFramework(
        ctx,
        row.workspaceId,
        args.designSystemId ?? row.designSystemId,
        args.framework ?? row.framework ?? 'react',
      );
    }
    const patch: Partial<typeof row> = {
      updatedAt: Date.now(),
    };
    if (args.name !== undefined) patch.name = args.name;
    // Slug-follows-name-until-real: while the project still has its onboarding
    // default name, keep the slug (and thus the sync folder) tracking the name,
    // so the first real rename re-slugs `untitled-project` → `checkout-flow`.
    // Once the name is real, the slug is frozen (this branch stops firing).
    // The `slugify(...) !== row.slug` guard skips the no-op case; without it,
    // `findAvailableProjectSlug` would count the row's own current slug as
    // taken and bump the result to `-2`.
    if (
      args.name !== undefined &&
      args.name !== row.name &&
      isDefaultProjectName(row.name) &&
      slugify(args.name) !== row.slug
    ) {
      patch.slug = await findAvailableProjectSlug(
        ctx,
        row.workspaceId,
        slugify(args.name),
      );
    }
    if (args.goal !== undefined) patch.goal = args.goal;
    if (args.description !== undefined) patch.description = args.description;
    if (args.designSystemId !== undefined) patch.designSystemId = args.designSystemId;
    if (args.version !== undefined) patch.version = args.version;
    if (args.framework !== undefined) patch.framework = args.framework;
    // Counts come straight off the wire now (the checkpoint derives them from
    // the live Y.Doc projection) rather than as a side-effect of a body write.
    if (args.statesCount !== undefined) patch.statesCount = args.statesCount;
    if (args.transitionsCount !== undefined) {
      patch.transitionsCount = args.transitionsCount;
    }
    await ctx.db.patch(args.projectId, patch);
  },
});

/**
 * Re-base a project onto a design system whose framework differs from the
 * project's current one. Switching react↔vue isn't a simple column patch: the
 * framework is read at load time and the canvas runtime, AST utils, and the
 * already-seeded Y.Doc all key off it. This is only safe on a brand-new,
 * empty project: the onboarding flow's sole caller (a freshly-created scratch
 * project the user re-bases onto an existing Vue design system).
 *
 * Atomic: patches designSystemId + framework + body (the new framework's
 * starter), then resets the project's yjsUpdates log to a fresh snapshot
 * encoding the new starter body. The client must then reload so the framework
 * is re-read and the new log is applied. Since issue #196 the log is the
 * bootstrap source (the body is no longer read at cold-load), so we reseed the
 * log here rather than leaving it empty for the client to fill; every project
 * must always have a non-empty log.
 */
export const rebaseFramework = mutation({
  args: {
    projectId: v.id('projects'),
    designSystemId: v.string(),
    framework: v.union(v.literal('react'), v.literal('vue')),
    body: v.string(),
  },
  handler: async (ctx, args) => {
    const row = await getLiveProject(ctx, args.projectId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    await resolveDsAndAssertFramework(
      ctx,
      row.workspaceId,
      args.designSystemId,
      args.framework,
    );
    await ctx.db.patch(args.projectId, {
      designSystemId: args.designSystemId,
      framework: args.framework,
      version: row.version + 1,
      updatedAt: Date.now(),
      // Refresh the Home-list counts from the new framework's starter content.
      // The body itself is not persisted (issue #196, Phase 4); the reseeded
      // log below is the source of truth.
      ...summarizeBody(args.body),
    });
    // Drop the old collaborative doc log, then reseed it from the new starter
    // body so the log stays the single bootstrap source (issue #196). Mirrors
    // the delete loop in `remove`. Presence and attendance are left alone, since
    // only the doc content needs resetting. The client reloads and applies these
    // canonical bytes, making its live doc a causal descendant of the seed (the
    // same discipline `useProjectYDoc` uses), so the freshly-rebased design
    // system cannot be lost to a clientId tie.
    //
    // Metadata is deleted inline, which is cheap and makes the old log invisible
    // to every reader the instant this commits, so the reloading client applies
    // the fresh seed alone. Bodies are swept in the background, batched and
    // scheduled, because deleting a body requires reading it and a large log
    // cannot be dropped in one execution. Before issue #266 this `.collect()`ed
    // the whole log with the bytes still on the row, so a project too big to
    // open was also too big to rebase.
    await deleteYjsMetasForProject(ctx, args.projectId);
    await ctx.scheduler.runAfter(0, internal.yjsLogSweep.sweepProject, {
      projectId: args.projectId,
    });
    // includes-trash: the row was just made or is being seeded.
    const seedRow = await ctx.db.get(args.projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, args.body, 'server:seed');
  },
});

/**
 * Delete a project and everything that hangs off it. Extracted from `remove`
 * (issue #164) because `designSystems.remove` now cascades a system's component
 * projects too, and a second hand-rolled copy of this list is how one of these
 * tables gets forgotten, as already happened to `projectImages` below.
 *
 * Caller owns authorization: this does no membership or entitlement check.
 */
export async function deleteProjectCascade(
  ctx: MutationCtx,
  projectId: Id<'projects'>,
  {
    tellSync = true,
  }: {
    /** False when the whole workspace goes. Synced computers then keep the folder. */
    tellSync?: boolean;
  } = {},
): Promise<void> {
  if (tellSync) await recordDeletedProject(ctx, projectId);

  // The log is swept in bounded batches behind the project row rather than
  // deleted inline: a body must be read to be deleted, so a large log exceeds
  // the 16 MB per-execution cap. Until issue #266 this threw on exactly the
  // projects that most needed deleting, and `cascadeDeleteWorkspace` inherits
  // it, so `users.deleteAccount` failed for anyone owning one.
  // Metadata inline, bodies swept in bounded batches behind the project row: a
  // body must be read to be deleted, so a large log exceeds the 16 MB
  // per-execution cap. Until issue #266 this threw on exactly the projects that
  // most needed deleting, and `cascadeDeleteWorkspace` inherits this function,
  // so `users.deleteAccount` failed outright for anyone owning one.
  await deleteYjsMetasForProject(ctx, projectId);
  await ctx.scheduler.runAfter(0, internal.yjsLogSweep.sweepProject, { projectId });

  // Agent runs whose `projectId` is this project, and their transcripts. Swept
  // in batches for the same reason. A run the worker still holds is cancelled
  // and deleted once it has ended (see `runSweep.ts`).
  await ctx.scheduler.runAfter(0, internal.runSweep.sweepProject, { projectId });

  const presence = await ctx.db
    .query('presence')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .collect();
  for (const p of presence) await ctx.db.delete(p._id);

  const attendance = await ctx.db
    .query('attendance')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .collect();
  for (const a of attendance) await ctx.db.delete(a._id);

  // Externalized snapshot bodies: drop both the rows and their storage blobs.
  const snapshots = await ctx.db
    .query('projectSnapshots')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .collect();
  for (const s of snapshots) {
    await ctx.storage.delete(s.dataStorageId);
    await ctx.db.delete(s._id);
  }

  // Dropped-in images (issue #164, a pre-existing leak, not this feature's bug).
  // Deleting a project left both the rows and their storage blobs behind, with
  // nothing referencing them. Harmless at ordinary project churn; a Revert /
  // re-Edit cycle on a 25-component system makes it routine.
  const images = await ctx.db
    .query('projectImages')
    .withIndex('by_project', (q) => q.eq('projectId', projectId))
    .collect();
  for (const img of images) {
    try {
      await ctx.storage.delete(img.storageId);
    } catch {
      // Already gone; the row still has to go.
    }
    await ctx.db.delete(img._id);
  }

  for (const table of ['stateRenderStatus', 'editorAgentMessages', 'editorAgentThreads', 'frameVersions'] as const) {
    const rows = await ctx.db
      .query(table)
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    for (const r of rows) await ctx.db.delete(r._id);
  }

  await ctx.db.delete(projectId);
}

/**
 * Leave a record for computers that are off, so they can remove their files.
 * A computer compares `stateVector` with what it last synced. With no vector it
 * keeps the folder, because it may hold a change that the server never had.
 */
async function recordDeletedProject(ctx: MutationCtx, projectId: Id<'projects'>): Promise<void> {
  // includes-trash: a project is deleted for good from Trash.
  const project = await ctx.db.get(projectId);
  if (!project) return;
  const doc = await loadProjectDoc(ctx, projectId);
  const stateVector = doc && stateVectorOf(doc);
  await ctx.db.insert('deletedProjects', {
    projectId,
    workspaceId: project.workspaceId,
    deletedAt: Date.now(),
    ...(stateVector ? { stateVector } : {}),
  });
}

/** Moves the project to Trash. `trash.deleteForever` deletes it for good. */
export const remove = mutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const row = await getLiveProject(ctx, projectId);
    if (!row) return;
    const { userId } = await requireMembership(ctx, row.workspaceId, 'editor');
    await moveProjectsToTrash(ctx, {
      projects: [row],
      userId,
      from: 'app',
      batchId: crypto.randomUUID(),
    });
  },
});

// One-time migration: copy `constraints` → `description` on every project row
// that hasn't been migrated yet, and clear the legacy `constraints` field.
// Idempotent: re-running is a no-op once every row has a description set.
// Run via: `npx backend run projects:migrateConstraintsToDescription`.
// Once verified on every deployment, the legacy `constraints` field can be
// removed from `backend/schema.ts` and `readDescription` simplified.
export const migrateConstraintsToDescription = internalMutation({
  args: {},
  handler: async (ctx) => {
    // includes-trash: upkeep of every row.
    const rows = await ctx.db.query('projects').collect();
    let migrated = 0;
    for (const row of rows) {
      const hasLegacy = typeof row.constraints === 'string';
      const hasNew = typeof row.description === 'string';
      if (!hasLegacy && hasNew) continue;
      await ctx.db.patch(row._id, {
        description: row.description ?? row.constraints ?? '',
        constraints: undefined,
      });
      migrated += 1;
    }
    return { migrated, total: rows.length };
  },
});

// Backfill `shareSlug` on every project row missing one. Idempotent: rows
// that already have a slug are skipped, so re-running after a partial run
// (or after new pre-backfill projects sneak in during a long deployment) is
// safe. Run via: `npx backend run projects:migrateAddShareSlug`.
export const migrateAddShareSlug = internalMutation({
  args: {},
  handler: async (ctx) => {
    // includes-trash: upkeep of every row.
    const rows = await ctx.db.query('projects').collect();
    let migrated = 0;
    for (const row of rows) {
      if (typeof row.shareSlug === 'string' && row.shareSlug.length > 0) continue;
      // Component projects are minted deliberately without a share slug (issue
      // #164, decision 3): they're pending edits to a design system, not work
      // anyone should be able to hand out a public link to. `play.ts` refuses
      // to resolve them anyway, so this is the second lock rather than the
      // only one; but a backfill that mints slugs for them would quietly undo
      // the first.
      if (row.source === 'component-import') continue;
      const shareSlug = await mintUniqueShareSlug(ctx);
      await ctx.db.patch(row._id, { shareSlug });
      migrated += 1;
    }
    return { migrated, total: rows.length };
  },
});

