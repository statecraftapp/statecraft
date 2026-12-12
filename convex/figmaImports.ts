import { v } from 'convex/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { cancelRunRow } from './runFailure';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { requireServiceToken, normalizeBearer, peekServiceToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { assertFigmaAccess } from './lib/figmaAccess';
import { readDesignSystemBody } from './lib/designSystemBodies';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  mintUniqueShareSlug,
  slugify,
  summarizeBody,
} from './projects';
import { appendYjsRow, hasYjsRows } from './lib/yjsLog';
import { figmaFrameValidator } from './runFields';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  isTerminal,
  lastRunTurnIndex,
  listRunTurns,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  type RunOf,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';

// A Figma import is a `runs` row with `kind: 'figmaImport'`. This module is its
// public facade: the editor's and the worker's `api.figmaImports.*` paths are
// unchanged, and every run id is checked to be this kind.
const KIND = 'figmaImport' as const;
type FigmaRun = RunOf<typeof KIND>;
const runIdArg = v.id('runs');

// -----------------------------------------------------------------------------
// Import from Figma: run lifecycle (parallels journeyImports.ts).
//
//   queued ──(claim, no projectId)──► surveying ──► awaiting_pick
//                                                        │
//                                        (markFramesPicked mints one project,
//                                         sets projectId, back to queued)
//                                                        ▼
//   queued ──(claim, projectId set)──► building ──► idle ──► done
//
// The pick step mints a single project and re-queues the same run (with
// projectId now set) for the build phase; the claim uses projectId-presence
// (not a targetedJourney) to decide surveying-vs-building. This is the
// deliberate divergence from journey-import, which spawns one child run per
// pick (→ N projects).
// -----------------------------------------------------------------------------

// Parse a pasted Figma URL (or bare file key) into a file key + optional node
// id. Accepts both the legacy `/file/:key` and the newer `/design/:key` hosts,
// and normalizes the `node-id` query param (Figma URLs use `123-456`, the REST
// API wants `123:456`). Exported for reuse/tests. Returns null if no key.
export function parseFigmaUrl(raw: string): { fileKey: string; nodeId?: string } | null {
  const s = raw.trim();
  if (!s) return null;
  // Bare file key (Figma keys are alphanumeric, ~22 chars).
  if (/^[A-Za-z0-9]{10,128}$/.test(s)) return { fileKey: s };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/.test(url.hostname)) return null;
  const m = url.pathname.match(/\/(?:file|design)\/([A-Za-z0-9]+)/);
  if (!m) return null;
  const fileKey = m[1];
  const rawNode = url.searchParams.get('node-id') ?? undefined;
  const nodeId = rawNode ? rawNode.replace(/-/, ':') : undefined;
  return { fileKey, nodeId };
}

// -----------------------------------------------------------------------------
// User-facing: create / cancel / mark frames picked
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    // The pasted Figma file URL (or bare key). Parsed server-side.
    figmaUrl: v.string(),
    // The name of the user's coding agent, when it builds the frames in
    // place of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertFigmaAccess(ctx);
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    // Require a connected Figma account (the worker fetches the token by run).
    const conn = await ctx.db
      .query('figmaConnections')
      .withIndex('by_user', (q) => q.eq('userId', member.userId))
      .unique();
    if (!conn) {
      throwAppError('PRECONDITION', {
        resource: 'figma-import',
        hint: 'figma-not-connected',
        message: 'Connect your Figma account first (Account → Integrations → Figma).',
      });
    }

    const parsed = parseFigmaUrl(args.figmaUrl);
    if (!parsed) {
      throwAppError('VALIDATION', {
        resource: 'figma-import',
        hint: 'bad-figma-url',
        message: 'That doesn\'t look like a Figma file link. Copy a file\'s URL from Figma (Share → Copy link).',
      });
    }

    // Framework / DS coherence: identical to journey-import.
    const ds = await ctx.db.get(args.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds.workspaceId !== args.workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
    }
    const dsFramework = ds.framework ?? 'react';
    if (dsFramework !== args.framework) {
      throwAppError('VALIDATION', {
        resource: 'figma-import',
        hint: 'framework-mismatch',
        message: `Framework mismatch: design system is ${dsFramework} but run requested ${args.framework}.`,
      });
    }

    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status: 'queued',
      figmaFileKey: parsed.fileKey,
      figmaNodeId: parsed.nodeId,
      designSystemId: args.designSystemId,
      framework: args.framework,
      frames: [],
      createdAt: now,
      updatedAt: now,
    });
    if (args.codingAgent) {
      await openLocalAgentHandoff(ctx, {
        runId,
        userId: member.userId,
        workspaceId: args.workspaceId,
        agentName: args.codingAgent,
      });
    }
    return { runId };
  },
});

export const cancel = mutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    // A held row gets `cancel_requested` and the worker stops at its next
    // boundary. A row no worker holds is ended here. See `cancelRunRow`.
    await cancelRunRow(ctx, row);
  },
});

// The divergent pick step: mint one project, mark the picked frames, and
// re-queue the same run (projectId now set) so the build phase claims it and
// appends every picked frame into that project.
export const markFramesPicked = mutation({
  args: {
    runId: runIdArg,
    frameNodeIds: v.array(v.string()),
  },
  handler: async (ctx, { runId, frameNodeIds }) => {
    await assertFigmaAccess(ctx);
    if (frameNodeIds.length === 0) {
      throwAppError('VALIDATION', { resource: 'figma-import', hint: 'no-frames-picked' });
    }
    const run = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, run.workspaceId, 'editor');
    if (run.status !== 'awaiting_pick') {
      throwAppError('CONFLICT', {
        resource: 'figma-import',
        hint: 'pick-wrong-status',
        message: `Run is in ${run.status} (must be awaiting_pick).`,
      });
    }
    const idSet = new Set(frameNodeIds);
    const unknown = [...idSet].filter((id) => !run.frames.some((f) => f.nodeId === id));
    if (unknown.length > 0) {
      throwAppError('VALIDATION', {
        resource: 'figma-import',
        hint: 'unknown-frame-ids',
        message: `Unknown frame id(s): ${unknown.join(', ')}.`,
      });
    }

    // Mint the single project up front (user-authed, same insert shape as
    // journeyImports.mintProjectForRun, minus the PR-review provenance).
    const now = Date.now();
    const nextFrames = run.frames.map((f) => ({ ...f, picked: idSet.has(f.nodeId) }));
    const name = deriveFigmaProjectName(
      run,
      nextFrames.filter((f) => f.picked),
    );
    const projectId = run.projectId ?? (await mintFigmaProject(ctx, run, name));

    await patchRun(ctx, runId, KIND, {
      frames: nextFrames,
      projectId,
      status: 'queued',
      updatedAt: now,
    });
    // Re-dispatch a worker for the build phase (the survey worker exited).
    return { projectId };
  },
});

// The imported project's name, composed from what the survey learned about the
// Figma file. Deliberately deterministic: the survey phase runs no LLM, and an
// extra model call to restate strings we already hold would cost tokens for
// nothing.
//
//   whole-file URL     → "Twenty UI"
//   URL with node-id   → "Twenty UI — Settings"        (the page/section)
//   exactly one frame  → "Twenty UI — Checkout"        (the frame beats the page)
//   nothing usable     → "Figma import"
//
// `MAX_PROJECT_NAME` mirrors trace's 80-char cap (trace/processRun.ts); Figma
// names are user-authored and `slugify`/`findAvailableProjectSlug` impose no
// length limit of their own.
const MAX_PROJECT_NAME = 80;
// Figma's auto-generated names carry no information, so appending "— Page 1"
// adds noise rather than a name.
const GENERIC_FIGMA_NAME = /^(page|frame|group|section|slice|untitled)(\s+\d+)?$/i;
// Written by pre-fix survey workers into `figmaFileName`. It looks like a real
// name, which is why it defeated the fallbacks below. Treat it as absent so a
// run still parked at `awaiting_pick` does not reproduce the bug.
const LEGACY_PLACEHOLDER = /^figma file$/i;

function cleanFigmaName(raw: string | undefined): string {
  const s = (raw ?? '').replace(/\s+/g, ' ').trim();
  return s && !LEGACY_PLACEHOLDER.test(s) ? s : '';
}

function deriveFigmaProjectName(
  run: FigmaRun,
  pickedFrames: Array<{ name: string }>,
): string {
  const file = cleanFigmaName(run.figmaFileName);
  // Most specific usable qualifier wins: a single picked frame beats the
  // page/section it came from. Each candidate has to clear the generic-name
  // check on its own, so a frame still called "Frame 12" falls through to the
  // page rather than suppressing the qualifier altogether.
  const detail =
    [pickedFrames.length === 1 ? pickedFrames[0].name : undefined, run.figmaScopeName]
      .map(cleanFigmaName)
      .find((c) => c && !GENERIC_FIGMA_NAME.test(c)) ?? '';

  // With no file name, the detail stands alone: "Settings" beats
  // "Figma import — Settings".
  const composed = !file
    ? detail || 'Figma import'
    : detail && detail.toLowerCase() !== file.toLowerCase()
      ? `${file} — ${detail}`
      : file;
  return composed.slice(0, MAX_PROJECT_NAME).trim();
}

// Shared project-mint used by the pick step. Inserts a `projects` row +
// seed-snapshots the collaborative log so the doc is non-empty before the
// worker appends any state.
async function mintFigmaProject(
  ctx: MutationCtx,
  run: FigmaRun,
  name: string,
): Promise<Id<'projects'>> {
  const slug = await findAvailableProjectSlug(ctx, run.workspaceId, slugify(name));
  const shareSlug = await mintUniqueShareSlug(ctx);
  const projectId = await ctx.db.insert('projects', {
    workspaceId: run.workspaceId,
    slug,
    name,
    goal: '',
    description: `Imported from Figma file ${run.figmaFileKey}.`,
    designSystemId: run.designSystemId,
    version: 1,
    statesCount: 0,
    transitionsCount: 0,
    createdBy: run.userId,
    updatedAt: Date.now(),
    framework: run.framework,
    shareSlug,
    source: 'figma-import',
  });
  const seedRow = await ctx.db.get(projectId);
  if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${run._id}`);
  return projectId;
}

// -----------------------------------------------------------------------------
// Queries: frontend / read-side
// -----------------------------------------------------------------------------

export const getById = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId);
    return row;
  },
});

export const listForWorkspace = query({
  args: { workspaceId: v.id('workspaces'), limit: v.optional(v.number()) },
  handler: async (ctx, { workspaceId, limit }) => {
    await requireMembership(ctx, workspaceId);
    return listWorkspaceRuns(ctx, workspaceId, KIND, Math.min(limit ?? 50, 200));
  },
});

export const listTurns = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return [];
    await requireMembership(ctx, row.workspaceId);
    return listRunTurns(ctx, runId);
  },
});

// -----------------------------------------------------------------------------
// Worker-facing (service-token authenticated, reuses the `journey:run` scope).
// -----------------------------------------------------------------------------

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('surveying'),
          v.literal('awaiting_pick'),
          v.literal('building'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      projectId: v.optional(v.id('projects')),
      figmaFileName: v.optional(v.string()),
      figmaScopeName: v.optional(v.string()),
      frames: v.optional(v.array(figmaFrameValidator)),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);

    if (patch.status !== undefined) {
      if (isTerminal(row.status)) {
        throwAppError('CONFLICT', {
          resource: 'figma-import',
          hint: 'terminal-state',
          message: `Cannot transition out of terminal state ${row.status}.`,
        });
      }
      if (
        row.status === 'cancel_requested' &&
        patch.status !== 'idle' &&
        patch.status !== 'failed' &&
        patch.status !== 'done'
      ) {
        throwAppError('CONFLICT', {
          resource: 'figma-import',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only idle/failed/done are allowed (got ${patch.status}).`,
        });
      }
    }

    const merged: RunPatch<typeof KIND> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.projectId !== undefined) merged.projectId = patch.projectId;
    if (patch.figmaFileName !== undefined) merged.figmaFileName = patch.figmaFileName;
    if (patch.figmaScopeName !== undefined) merged.figmaScopeName = patch.figmaScopeName;
    if (patch.frames !== undefined) merged.frames = patch.frames;
    await patchRun(ctx, runId, KIND, merged);
  },
});

// DS YAML + bundle info for the run (service-token gated, skips membership).
export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const bundleJsUrl = ds.bundleStorageId ? await ctx.storage.getUrl(ds.bundleStorageId) : null;
    const bundleCssUrl = ds.bundleCssStorageId ? await ctx.storage.getUrl(ds.bundleCssStorageId) : null;
    // DS bodies moved to the `designSystemBodies` side table, so `ds.yaml` is now
    // stale/empty; read the live YAML via the shared helper (mirrors
    // journeyImports.getDsForRun). Without this the build agent sees an empty
    // scope and recreates every frame as plain HTML instead of DS components.
    const dsBody = await readDesignSystemBody(ctx, ds);
    return {
      yaml: dsBody.yaml,
      framework: ds.framework ?? 'react',
      bundleExports: ds.bundleExports ?? [],
      hasFrame: ds.hasFrame ?? false,
      bundleJsUrl,
      bundleCssUrl,
    };
  },
});

export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS };
    return { status: row.status };
  },
});

// Highest turn index written so far, or -1 for a run with no turns yet.
//
// A Figma import is two worker invocations of the same run: the survey worker
// exits at `awaiting_pick`, and `markFramesPicked` dispatches a fresh one for
// the build. Each starts its own turn counter, so the build phase has to resume
// the survey's numbering or both write from 0 and `listTurns` (ordered by the
// `by_run` index on `[runId, turnIndex]`) interleaves them into nonsense.
//
// Deliberately its own query rather than a field on `getRunStatus`: that one is
// polled at the top of every agent loop iteration for cancel checks, and this
// value is needed exactly once per run.
export const getLastTurnIndex = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    if (!(await getRunOfKind(ctx, runId, KIND))) return -1;
    return lastRunTurnIndex(ctx, runId);
  },
});

export const appendTurn = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    turnIndex: v.number(),
    role: v.union(v.literal('user'), v.literal('assistant'), v.literal('system'), v.literal('tool')),
    content: v.string(),
    kind: v.union(v.literal('message'), v.literal('tool_use'), v.literal('tool_result'), v.literal('phase')),
  },
  handler: async (ctx, args) => {
    await requireServiceToken(ctx, normalizeBearer(args.serviceToken), 'journey:run');
    await requireRunOfKind(ctx, args.runId, KIND);
    await appendRunTurn(ctx, args.runId, {
      turnIndex: args.turnIndex,
      role: args.role,
      content: args.content,
      kind: args.kind,
    });
  },
});

// -----------------------------------------------------------------------------
// Worker-facing yjs materialization. The project is minted by markFramesPicked
// (user-authed), so the worker only seeds (idempotent no-op) + appends + flushes.
// -----------------------------------------------------------------------------

export const seedYjsForRun = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) throwAppError('PRECONDITION', { resource: 'figma-import', hint: 'no-project-yet' });
    const project = await ctx.db.get(run.projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    if (await hasYjsRows(ctx, project._id)) return { seeded: false };
    await insertSeedSnapshotRow(ctx, project, '', `agent:${runId}`);
    return { seeded: true };
  },
});

export const appendYjsUpdate = mutation({
  args: { serviceToken: v.string(), runId: runIdArg, bytes: v.bytes() },
  handler: async (ctx, { serviceToken, runId, bytes }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) throwAppError('PRECONDITION', { resource: 'figma-import', hint: 'no-project-yet' });
    await appendYjsRow(ctx, {
      projectId: run.projectId,
      clientId: `agent:${runId}`,
      bytes,
      kind: 'update',
    });
  },
});

export const flushProjectBody = mutation({
  args: { serviceToken: v.string(), runId: runIdArg, body: v.string() },
  handler: async (ctx, { serviceToken, runId, body }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return { flushed: false };
    await ctx.db.patch(run.projectId, { ...summarizeBody(body), updatedAt: Date.now() });
    return { flushed: true };
  },
});

// -----------------------------------------------------------------------------
// Dev-only helpers (no user auth) for `convex run` smoke tests.
// -----------------------------------------------------------------------------

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    figmaUrl: v.string(),
  },
  handler: async (ctx, args) => {
    const parsed = parseFigmaUrl(args.figmaUrl);
    if (!parsed) throwAppError('VALIDATION', { resource: 'figma-import', hint: 'bad-figma-url' });
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: args.userId,
      status: 'queued',
      figmaFileKey: parsed.fileKey,
      figmaNodeId: parsed.nodeId,
      designSystemId: args.designSystemId,
      framework: args.framework,
      frames: [],
      createdAt: now,
      updatedAt: now,
    });
    return { runId };
  },
});

export const _devGetStatus = internalQuery({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    return {
      status: row.status,
      projectId: row.projectId ?? null,
      currentPhase: row.currentPhase ?? null,
      lastError: row.lastError ?? null,
      frameCount: row.frames.length,
      pickedCount: row.frames.filter((f) => f.picked).length,
      updatedAt: row.updatedAt,
    };
  },
});

// Dev helper: pick frames without user auth (for smoke tests). Mirrors
// markFramesPicked's mint + re-queue but skips the membership check.
export const _devPickFrames = internalMutation({
  args: { runId: runIdArg, frameNodeIds: v.array(v.string()) },
  handler: async (ctx, { runId, frameNodeIds }) => {
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (run.status !== 'awaiting_pick') {
      throwAppError('CONFLICT', { resource: 'figma-import', hint: 'pick-wrong-status' });
    }
    const idSet = new Set(frameNodeIds);
    const nextFrames = run.frames.map((f) => ({ ...f, picked: idSet.has(f.nodeId) }));
    const name = deriveFigmaProjectName(
      run,
      nextFrames.filter((f) => f.picked),
    );
    const projectId = run.projectId ?? (await mintFigmaProject(ctx, run, name));
    await patchRun(ctx, runId, KIND, {
      frames: nextFrames,
      projectId,
      status: 'queued',
      updatedAt: Date.now(),
    });
    return { projectId };
  },
});
