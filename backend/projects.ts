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

// Read description with fallback to the legacy `constraints` column during migration.
function readDescription(row: { description?: string; constraints?: string }): string {
  return row.description ?? row.constraints ?? '';
}

// Encode initial content JSON into a canonical Y.Doc `snapshot` row in `yjsUpdates`.
// Malformed/empty JSON produces an empty valid snapshot; callers own the empty-log guard.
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
    // Non-JSON body produces an empty valid snapshot rather than throwing.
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

// True while a project still has its default name ("Untitled project" / "Untitled project N").
// While true, `update` keeps the slug tracking the name so the sync folder follows the first rename.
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

// 22-char base62 (128 random bits) opaque public identifier for the play viewer.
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
  throwAppError('INTERNAL', { message: 'Failed to mint a unique shareSlug after 8 attempts' });
}

/**
 * Resolve `designSystemId` (row id or `builtinKey`) in `workspaceId` and assert
 * its framework matches the project's `framework` (canvas runtime and AST utils
 * are framework-specific).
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
    // Return null rather than throwing: ProjectProvider subscribes at the router
    // root before the workspace gate renders.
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
      // Keep component projects in this list: ProjectContext builds the active
      // project from it, while Home filters them out client-side.
      componentContext: r.componentContext,
      ...listCounts(r),
    }));
  },
});

// Read denormalized Home-list counts maintained by create, update,
// rebaseFramework, flushProjectBody, and yjsUpdates.append.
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
      // Included so the sync daemon can enumerate component projects for local agents.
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
    // Content comes from the yjs log; callers of `get` only read row metadata.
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

// Shared `create` core for callers that authenticate outside a session (e.g. MCP OAuth).
export async function createProjectForUser(
  ctx: MutationCtx,
  userId: Id<'users'>,
  args: CreateProjectArgs,
): Promise<{ _id: Id<'projects'>; slug: string; shareSlug: string }> {
    const member = await requireMembershipForUser(ctx, args.workspaceId, userId, 'editor');
    // Enforce react/vue framework match between project and design system.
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
      // Content lives in the yjs log seeded below; only denormalized counts are stored here.
      ...summarizeBody(args.body),
      createdBy: member.userId,
      updatedAt: Date.now(),
      framework: projectFramework,
      shareSlug,
      // Distinguishes manual Home projects from journey-import / PR-review projects.
      source: 'manual',
    });
    // Seed the yjs log at creation so every project has a non-empty log; re-read
    // the row so the seed carries the freshly-stamped slug, shareSlug, and counts.
    // includes-trash: the row was just made or is being seeded.
    const seedRow = await ctx.db.get(_id);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, args.body, 'server:seed');
    return { _id, slug, shareSlug };
}

/**
 * Idempotently seed an empty Y.js snapshot into `yjsUpdates` if the project
 * has no log rows yet (used by the daemon's `SyncEngine::start` and editor
 * cold-load self-heal). Requires workspace editor membership.
 */
export const seedYjsFromBodyIfEmpty = mutation({
  args: { projectId: v.id('projects') },
  handler: async (ctx, { projectId }) => {
    const row = await getLiveProject(ctx, projectId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (await hasYjsRows(ctx, projectId)) return { seeded: false };

    // Sentinel clientId distinguishes server/daemon seeds from browser tab seeds.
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
    // Denormalized Home-list counts sent by the editor checkpoint.
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  },
  handler: async (ctx, args) => {
    const row = await getLiveProject(ctx, args.projectId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'project' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    // Re-check framework match against the effective (incoming ?? stored) pair.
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
    // Keep slug tracking the name while the project still has its default name.
    // The `slugify(...) !== row.slug` guard avoids bumping an unchanged slug to `-2`.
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
    if (args.statesCount !== undefined) patch.statesCount = args.statesCount;
    if (args.transitionsCount !== undefined) {
      patch.transitionsCount = args.transitionsCount;
    }
    await ctx.db.patch(args.projectId, patch);
  },
});

/**
 * Re-base a brand-new scratch project onto a design system of a different
 * framework (react <-> vue). Atomically patches designSystemId, framework, and
 * counts, drops the old yjs log, and reseeds it from the new starter body.
 * The client must reload to re-read the framework and apply the fresh log.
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
      // Refresh denormalized counts from the new framework's starter content.
      ...summarizeBody(args.body),
    });
    // Drop yjs metadata inline so the old log is immediately invisible to readers,
    // sweep body blobs asynchronously in bounded batches, then reseed from the
    // new starter body so the reloading client's doc descends from it.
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
 * Cascade-delete a project and all dependent rows/storage blobs.
 * Caller owns authorization.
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

  // Drop metadata inline and sweep body blobs in bounded background batches.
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

  // Drop uploaded project images and their storage blobs.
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

// One-time idempotent migration: copy `constraints` -> `description` on every
// project row that has not been migrated yet, and clear `constraints`.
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

// Idempotent migration: backfill `shareSlug` on any project row missing one.
export const migrateAddShareSlug = internalMutation({
  args: {},
  handler: async (ctx) => {
    // includes-trash: upkeep of every row.
    const rows = await ctx.db.query('projects').collect();
    let migrated = 0;
    for (const row of rows) {
      if (typeof row.shareSlug === 'string' && row.shareSlug.length > 0) continue;
      // Component projects intentionally have no public shareSlug (pending DS edits).
      if (row.source === 'component-import') continue;
      const shareSlug = await mintUniqueShareSlug(ctx);
      await ctx.db.patch(row._id, { shareSlug });
      migrated += 1;
    }
    return { migrated, total: rows.length };
  },
});

