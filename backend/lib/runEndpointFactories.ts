// Strictly-typed endpoint factories for the repetitive thin query/mutation
// shells shared across the worker-backed run modules (`figmaImports.ts`,
// `traceRuns.ts`, `componentImports.ts`, `designSystemPreviewRuns.ts`,
// `proposalRuns.ts`, `exportRuns.ts`, `journeyImports.ts`,
// `designSystemImports.ts`, `prReviewRuns.ts`).
//
// Each run module keeps its own file and exported endpoint names so all
// wire-level RPC paths (`"proposalRuns:cancel"`, etc.) and generated types
// remain identical. Bespoke `create*`, `update`, and domain-heavy endpoints
// stay explicit in their owning modules.

import { v } from '../../server/runtime/values';
import { mutation, query } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import { cancelRunRow } from '../runFailure';
import { requireMembership } from '../workspaces';
import { peekRunToken, requireRunToken } from '../serviceTokens';
import { insertSeedSnapshotRow, summarizeBody } from '../projects';
import { throwAppError } from './appErrors';
import { mintFolderGrant, recordLocalFolder } from './folderRelay';
import { getLiveProject } from './liveProject';
import {
  drainPrompts,
  ensureOutboundAttemptId,
  loadDsProjectionForRun,
} from './outboundRun';
import { resolveComponentSetContext } from './pendingEdits';
import {
  appendRunTurn,
  getRunOfKind,
  listRunTurns,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  RUN_RESOURCE,
  type RunKind,
  type RunOf,
  type RunStatusOf,
  VANISHED_RUN_STATUS,
  WORKER_SCOPE,
} from './runs';
import { appendYjsRow, hasYjsRows } from './yjsLog';
import {
  readYjsBytesForProject,
  readYjsIdsForProject,
  resolveRunProjectId,
} from './yjsRunReads';

const runIdArg = v.id('runs');

const turnRoleValidator = v.union(
  v.literal('user'),
  v.literal('assistant'),
  v.literal('system'),
  v.literal('tool'),
);

const turnKindValidator = v.union(
  v.literal('message'),
  v.literal('tool_use'),
  v.literal('tool_result'),
  v.literal('phase'),
);

type RunKindWithPrompts = {
  [K in RunKind]: 'queuedUserPrompts' extends keyof RunOf<K> ? K : never;
}[RunKind];

type RunKindWithProjectId = {
  [K in RunKind]: 'projectId' extends keyof RunOf<K> ? K : never;
}[RunKind];

type RunKindWithFolderRendezvous = {
  [K in RunKind]: 'folderRendezvous' extends keyof RunOf<K> ? K : never;
}[RunKind];

type OutboundRunKind = 'proposal' | 'export';

// -----------------------------------------------------------------------------
// User-facing endpoints
// -----------------------------------------------------------------------------

export function makeRunCancel(kind: RunKind) {
  return mutation({
    args: { runId: runIdArg },
    handler: async (ctx, { runId }) => {
      const row = await requireRunOfKind(ctx, runId, kind);
      await requireMembership(ctx, row.workspaceId, 'editor');
      // A held row gets `cancel_requested` and the worker stops at its next
      // boundary. A row no worker holds is ended here. See `cancelRunRow`.
      await cancelRunRow(ctx, row);
    },
  });
}

export function makeRunGetById<K extends RunKind>(kind: K) {
  return query({
    args: { runId: runIdArg },
    handler: async (ctx, { runId }): Promise<RunOf<K> | null> => {
      const row = await getRunOfKind(ctx, runId, kind);
      if (!row) return null;
      await requireMembership(ctx, row.workspaceId);
      return row;
    },
  });
}

export function makeRunListForWorkspace<K extends RunKind>(kind: K) {
  return query({
    args: { workspaceId: v.id('workspaces'), limit: v.optional(v.number()) },
    handler: async (ctx, { workspaceId, limit }): Promise<RunOf<K>[]> => {
      await requireMembership(ctx, workspaceId);
      return listWorkspaceRuns(ctx, workspaceId, kind, Math.min(limit ?? 50, 200));
    },
  });
}

export function makeRunListAllForWorkspace<K extends RunKind>(kind: K, limit = 200) {
  return query({
    args: { workspaceId: v.id('workspaces') },
    handler: async (ctx, { workspaceId }): Promise<RunOf<K>[]> => {
      await requireMembership(ctx, workspaceId);
      return listWorkspaceRuns(ctx, workspaceId, kind, limit);
    },
  });
}

export function makeRunListTurns(kind: RunKind) {
  return query({
    args: { runId: runIdArg },
    handler: async (ctx, { runId }): Promise<Doc<'runTurns'>[]> => {
      const row = await getRunOfKind(ctx, runId, kind);
      if (!row) return [];
      await requireMembership(ctx, row.workspaceId);
      return listRunTurns(ctx, runId);
    },
  });
}

export function makeRunAppendQueuedPrompt(kind: RunKindWithPrompts) {
  const resource = RUN_RESOURCE[kind];
  return mutation({
    args: { runId: runIdArg, text: v.string() },
    handler: async (ctx, { runId, text }) => {
      const trimmed = text.trim();
      if (!trimmed) throwAppError('VALIDATION', { resource, hint: 'prompt-empty' });
      if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource, hint: 'prompt-too-long' });
      const row = await requireRunOfKind(ctx, runId, kind);
      await requireMembership(ctx, row.workspaceId, 'editor');
      const now = Date.now();
      const id = `qup_${now}_${Math.random().toString(36).slice(2, 10)}`;
      await patchRun(ctx, runId, kind, {
        queuedUserPrompts: row.queuedUserPrompts.concat({
          id,
          text: trimmed,
          ts: now,
          consumedAt: undefined,
        }),
        updatedAt: now,
      });
      return { promptId: id };
    },
  });
}

export function makeRunAuthorizeFolderServe(
  kind: RunKindWithFolderRendezvous,
  opts?: { includeMode?: boolean },
) {
  const resource = RUN_RESOURCE[kind];
  const includeMode = opts?.includeMode ?? false;
  return mutation({
    // `localPath`: Local mode only. See `recordLocalFolder`.
    args: { runId: runIdArg, localPath: v.optional(v.string()) },
    handler: async (ctx, { runId, localPath }) => {
      const row = await requireRunOfKind(ctx, runId, kind);
      // Any workspace member can read the run, but only its owner may serve
      // files from their own machine for it — bind the serve grant to userId.
      const member = await requireMembership(ctx, row.workspaceId, 'editor');
      if (row.userId !== member.userId) {
        throwAppError('FORBIDDEN_MEMBERSHIP', { resource });
      }
      if (localPath !== undefined) {
        const fields = recordLocalFolder(row, resource, localPath);
        await patchRun(ctx, runId, kind, { ...fields, updatedAt: Date.now() });
        return { runId, direct: true as const };
      }
      const grant = await mintFolderGrant(row, resource);
      await patchRun(ctx, runId, kind, {
        folderRendezvous: includeMode
          ? {
              secretHash: grant.secretHash,
              expiresAt: grant.expiresAt,
              mode: grant.mode,
            }
          : {
              secretHash: grant.secretHash,
              expiresAt: grant.expiresAt,
            },
        updatedAt: Date.now(),
      });
      return {
        runId,
        secret: grant.secret,
        relayUrl: grant.relayUrl,
        expiresAt: grant.expiresAt,
      };
    },
  });
}

// -----------------------------------------------------------------------------
// Worker-facing transcript, status, and prompt-drain endpoints
// -----------------------------------------------------------------------------

export function makeRunAppendTurn(kind: RunKind) {
  const scope = WORKER_SCOPE[kind];
  return mutation({
    args: {
      serviceToken: v.string(),
      runId: runIdArg,
      turnIndex: v.number(),
      role: turnRoleValidator,
      content: v.string(),
      kind: turnKindValidator,
    },
    handler: async (ctx, args) => {
      await requireRunToken(ctx, args.serviceToken, args.runId, scope);
      await requireRunOfKind(ctx, args.runId, kind);
      await appendRunTurn(ctx, args.runId, {
        turnIndex: args.turnIndex,
        role: args.role,
        content: args.content,
        kind: args.kind,
      });
    },
  });
}

export function makeOutboundRunAppendTurn(kind: OutboundRunKind) {
  const scope = WORKER_SCOPE[kind];
  return mutation({
    args: {
      serviceToken: v.string(),
      runId: runIdArg,
      expectedAttemptId: v.string(),
      turnIndex: v.number(),
      role: turnRoleValidator,
      content: v.string(),
      kind: turnKindValidator,
    },
    handler: async (ctx, args) => {
      await requireRunToken(ctx, args.serviceToken, args.runId, scope);
      const row = await requireRunOfKind(ctx, args.runId, kind);
      ensureOutboundAttemptId(row, args.expectedAttemptId, kind);
      await appendRunTurn(ctx, args.runId, {
        turnIndex: args.turnIndex,
        role: args.role,
        content: args.content,
        kind: args.kind,
      });
    },
  });
}

export function makeRunGetTurns(kind: RunKind) {
  const scope = WORKER_SCOPE[kind];
  return query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      if (!(await getRunOfKind(ctx, runId, kind))) return [];
      const turns = await listRunTurns(ctx, runId);
      return turns.map((t) => ({
        _id: t._id,
        turnIndex: t.turnIndex,
        role: t.role,
        content: t.content,
        kind: t.kind,
      }));
    },
  });
}

export function makeRunGetTurnsFull(kind: RunKind) {
  const scope = WORKER_SCOPE[kind];
  return query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }): Promise<Doc<'runTurns'>[]> => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      if (!(await getRunOfKind(ctx, runId, kind))) return [];
      return listRunTurns(ctx, runId);
    },
  });
}

export function makeRunDrainQueuedPrompts(kind: RunKindWithPrompts) {
  const scope = WORKER_SCOPE[kind];
  return mutation({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }) => {
      await requireRunToken(ctx, serviceToken, runId, scope);
      const row = await requireRunOfKind(ctx, runId, kind);
      const now = Date.now();
      const { next, drained } = drainPrompts(row.queuedUserPrompts, now);
      if (drained.length === 0) {
        return { drained: [] as Array<{ id: string; text: string; ts: number }> };
      }
      await patchRun(ctx, runId, kind, { queuedUserPrompts: next, updatedAt: now });
      return { drained };
    },
  });
}

export function makeOutboundRunDrainQueuedPrompts(kind: OutboundRunKind) {
  const scope = WORKER_SCOPE[kind];
  return mutation({
    args: { serviceToken: v.string(), runId: runIdArg, expectedAttemptId: v.string() },
    handler: async (ctx, { serviceToken, runId, expectedAttemptId }) => {
      await requireRunToken(ctx, serviceToken, runId, scope);
      const row = await requireRunOfKind(ctx, runId, kind);
      ensureOutboundAttemptId(row, expectedAttemptId, kind);
      const now = Date.now();
      const { next, drained } = drainPrompts(row.queuedUserPrompts, now);
      if (drained.length === 0) {
        return { drained: [] as Array<{ id: string; text: string; ts: number }> };
      }
      await patchRun(ctx, runId, kind, { queuedUserPrompts: next, updatedAt: now });
      return { drained };
    },
  });
}

export function makeRunGetStatus<K extends RunKindWithPrompts>(kind: K) {
  const scope = WORKER_SCOPE[kind];
  return query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (
      ctx,
      { serviceToken, runId },
    ): Promise<{ status: RunStatusOf<K>; queuedCount: number }> => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const row: RunOf<RunKindWithPrompts> | null = await getRunOfKind(ctx, runId, kind);
      if (!row) return { ...VANISHED_RUN_STATUS } as { status: RunStatusOf<K>; queuedCount: number };
      return {
        status: row.status as RunStatusOf<K>,
        queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
      };
    },
  });
}

export function makeOutboundRunGetStatus<K extends OutboundRunKind>(kind: K) {
  const scope = WORKER_SCOPE[kind];
  return query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (
      ctx,
      { serviceToken, runId },
    ): Promise<{ status: RunStatusOf<K>; attemptId: string | undefined; queuedCount: number }> => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const row: RunOf<OutboundRunKind> | null = await getRunOfKind(ctx, runId, kind);
      if (!row) {
        return { ...VANISHED_RUN_STATUS, attemptId: undefined } as {
          status: RunStatusOf<K>;
          attemptId: string | undefined;
          queuedCount: number;
        };
      }
      return {
        status: row.status as RunStatusOf<K>,
        attemptId: row.attemptId,
        queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
      };
    },
  });
}

export function makeOutboundRunGetDs(kind: OutboundRunKind) {
  const scope = WORKER_SCOPE[kind];
  return query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      return loadDsProjectionForRun(ctx, run.designSystemId);
    },
  });
}

export function makeOutboundRunGetComponentSet(kind: OutboundRunKind) {
  const scope = WORKER_SCOPE[kind];
  return query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      if (!run.coveredComponents?.length) return null;
      const ds = run.designSystemId ? await ctx.db.get(run.designSystemId) : null;
      return {
        dsName: ds?.name ?? 'the design system',
        components: await resolveComponentSetContext(ctx, run.coveredComponents),
      };
    },
  });
}

// -----------------------------------------------------------------------------
// Worker-facing Y.Doc read & write materialization endpoints
// -----------------------------------------------------------------------------

export function makeRunYjsWrites(kind: RunKindWithProjectId) {
  const scope = WORKER_SCOPE[kind];
  const resource = RUN_RESOURCE[kind];

  const seedYjsForRun = mutation({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }) => {
      await requireRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      if (!run.projectId) throwAppError('PRECONDITION', { resource, hint: 'no-project-yet' });
      const project = await getLiveProject(ctx, run.projectId);
      if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
      if (await hasYjsRows(ctx, project._id)) return { seeded: false };
      await insertSeedSnapshotRow(ctx, project, '', `agent:${runId}`);
      return { seeded: true };
    },
  });

  const appendYjsUpdate = mutation({
    args: { serviceToken: v.string(), runId: runIdArg, bytes: v.bytes() },
    handler: async (ctx, { serviceToken, runId, bytes }) => {
      await requireRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      if (!run.projectId) throwAppError('PRECONDITION', { resource, hint: 'no-project-yet' });
      await appendYjsRow(ctx, {
        projectId: run.projectId,
        clientId: `agent:${runId}`,
        bytes,
        kind: 'update',
      });
    },
  });

  const flushProjectBody = mutation({
    args: { serviceToken: v.string(), runId: runIdArg, body: v.string() },
    handler: async (ctx, { serviceToken, runId, body }) => {
      await requireRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      if (!run.projectId) return { flushed: false };
      await ctx.db.patch(run.projectId, { ...summarizeBody(body), updatedAt: Date.now() });
      return { flushed: true };
    },
  });

  return { seedYjsForRun, appendYjsUpdate, flushProjectBody };
}

export function makeRunYjsReads(kind: RunKindWithProjectId) {
  const scope = WORKER_SCOPE[kind];

  const listYjsIdsForRun = query({
    args: { serviceToken: v.string(), runId: runIdArg },
    handler: async (ctx, { serviceToken, runId }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      if (!run.projectId) return [];
      return readYjsIdsForProject(ctx, run.projectId);
    },
  });

  const getYjsBytesForRun = query({
    args: { serviceToken: v.string(), runId: runIdArg, ids: v.array(v.id('yjsUpdates')) },
    handler: async (ctx, { serviceToken, runId, ids }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      if (!run.projectId) return [];
      return readYjsBytesForProject(ctx, run.projectId, ids);
    },
  });

  return { listYjsIdsForRun, getYjsBytesForRun };
}

export function makeOutboundRunYjsReads(kind: OutboundRunKind) {
  const scope = WORKER_SCOPE[kind];

  const listYjsIdsForRun = query({
    args: {
      serviceToken: v.string(),
      runId: runIdArg,
      projectId: v.optional(v.id('projects')),
    },
    handler: async (ctx, { serviceToken, runId, projectId }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      const ownProjectId = run.kind === 'proposal' ? run.sourceProjectId : run.projectId;
      return readYjsIdsForProject(
        ctx,
        resolveRunProjectId(ownProjectId, run.coveredComponents, projectId),
      );
    },
  });

  const getYjsBytesForRun = query({
    args: {
      serviceToken: v.string(),
      runId: runIdArg,
      ids: v.array(v.id('yjsUpdates')),
      projectId: v.optional(v.id('projects')),
    },
    handler: async (ctx, { serviceToken, runId, ids, projectId }) => {
      await peekRunToken(ctx, serviceToken, runId, scope);
      const run = await requireRunOfKind(ctx, runId, kind);
      const ownProjectId = run.kind === 'proposal' ? run.sourceProjectId : run.projectId;
      return readYjsBytesForProject(
        ctx,
        resolveRunProjectId(ownProjectId, run.coveredComponents, projectId),
        ids,
      );
    },
  });

  return { listYjsIdsForRun, getYjsBytesForRun };
}
