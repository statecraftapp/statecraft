import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { assertFigmaAccess } from './lib/figmaAccess';
import { readDesignSystemBody } from './lib/designSystemBodies';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  mintUniqueShareSlug,
  slugify,
} from './projects';
import { figmaFrameValidator } from './runFields';
import {
  getRunOfKind,
  insertRun,
  isTerminal,
  lastRunTurnIndex,
  patchRun,
  requireProjectInRunWorkspace,
  requireRunOfKind,
  type RunOf,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import {
  makeRunAppendTurn,
  makeRunCancel,
  makeRunGetById,
  makeRunListForWorkspace,
  makeRunListTurns,
  makeRunYjsWrites,
} from './lib/runEndpointFactories';
import { bundleUrlsForWorker } from './lib/bundlePeers';

// Public facade for `runs` rows with `kind: 'figmaImport'`. Every endpoint
// checks that the run id has this kind.
const KIND = 'figmaImport' as const;
type FigmaRun = RunOf<typeof KIND>;
const runIdArg = v.id('runs');

// Run lifecycle:
//   queued (no projectId) -> surveying -> awaiting_pick
//   markFramesPicked mints one project, sets projectId, re-queues the same run
//   queued (projectId set) -> building -> idle -> done
// Unlike journeyImports (which spawns a child run per pick), Figma imports
// reuse the same run and use `projectId` presence to distinguish survey vs build.

// Parses a Figma URL (`/file/:key` or `/design/:key`) or bare file key into a
// fileKey and optional nodeId (normalizing `123-456` to REST API `123:456`).
export function parseFigmaUrl(raw: string): { fileKey: string; nodeId?: string } | null {
  const s = raw.trim();
  if (!s) return null;
  // Bare file key (alphanumeric, ~22 chars).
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

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    figmaUrl: v.string(),
    // Local coding agent name when building frames without an Anthropic key (see localAgentTasks.ts).
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertFigmaAccess(ctx);
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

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

export const cancel = makeRunCancel(KIND);

// Mints a project for the picked frames and re-queues the run for the build phase.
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
    return { projectId };
  },
});

// Mirrors trace/processRun.ts 80-char cap; slugify imposes no length limit.
const MAX_PROJECT_NAME = 80;
const GENERIC_FIGMA_NAME = /^(page|frame|group|section|slice|untitled)(\s+\d+)?$/i;
// Legacy survey workers wrote "Figma file" as a placeholder; treat as absent.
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
  // Prefer a single picked frame name over the scope/page name, falling through
  // if the frame has a generic auto-generated name.
  const detail =
    [pickedFrames.length === 1 ? pickedFrames[0].name : undefined, run.figmaScopeName]
      .map(cleanFigmaName)
      .find((c) => c && !GENERIC_FIGMA_NAME.test(c)) ?? '';

  const composed = !file
    ? detail || 'Figma import'
    : detail && detail.toLowerCase() !== file.toLowerCase()
      ? `${file} — ${detail}`
      : file;
  return composed.slice(0, MAX_PROJECT_NAME).trim();
}

// Inserts a `projects` row and seeds its Yjs log so the doc is non-empty before the worker writes.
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
  // includes-trash: the row was just made or is being seeded.
  const seedRow = await ctx.db.get(projectId);
  if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${run._id}`);
  return projectId;
}

export const getById = makeRunGetById(KIND);
export const listForWorkspace = makeRunListForWorkspace(KIND);
export const listTurns = makeRunListTurns(KIND);

// Worker-facing endpoints (service-token authenticated, reuses `journey:run` scope).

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
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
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
    if (patch.projectId !== undefined) {
      await requireProjectInRunWorkspace(ctx, row, patch.projectId);
      merged.projectId = patch.projectId;
    }
    if (patch.figmaFileName !== undefined) merged.figmaFileName = patch.figmaFileName;
    if (patch.figmaScopeName !== undefined) merged.figmaScopeName = patch.figmaScopeName;
    if (patch.frames !== undefined) merged.frames = patch.frames;
    await patchRun(ctx, runId, KIND, merged);
  },
});

export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const { bundleJsUrl, bundleCssUrl } = await bundleUrlsForWorker(ctx.storage, ds);
    // Live YAML lives in `designSystemBodies`, not `ds.yaml`.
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
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS };
    return { status: row.status };
  },
});

// Highest turn index written so far, or -1 if none. The build worker fetches
// this once on startup to continue the survey worker's turn numbering without
// interleaving `by_run` indices. Kept separate from `getRunStatus`, which is
// polled on every loop iteration.
export const getLastTurnIndex = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    if (!(await getRunOfKind(ctx, runId, KIND))) return -1;
    return lastRunTurnIndex(ctx, runId);
  },
});

export const appendTurn = makeRunAppendTurn(KIND);

// Worker-facing Yjs writes (project is already minted by markFramesPicked).
export const { seedYjsForRun, appendYjsUpdate, flushProjectBody } = makeRunYjsWrites(KIND);

// Internal test helpers (bypass user auth for smoke tests).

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
