// Trace runs (`runs` rows with `kind: 'trace'`) capture a web page (URL, pasted
// HTML, or browser-extension digest) and rebuild it as a frame using the
// workspace's design system.
//
// Worker-facing functions mirror `journeyImports` argument-for-argument so the
// worker reuses ProjectMutator and the extract loop via a run-surface adapter
// (`services/journey-worker/src/trace`).
//
// Lifecycle:  queued → capturing → building → idle ⇄ (refinement) → done
//                                     │
//                                     ├─ failed
//                                     └─ cancel_requested → idle | failed

import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { resolveProjectDesign } from './lib/outboundRun';
import { checkUrlForSsrf, privateHostsAllowed } from './lib/ssrfGuard';
import { readDesignSystemBody } from './lib/designSystemBodies';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  mintUniqueShareSlug,
  slugify,
} from './projects';
import { queuedUserPromptValidator, traceCaptureValidator } from './runFields';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  isTerminal,
  lastRunTurnIndex,
  patchRun,
  requireProjectInRunWorkspace,
  requireRunOfKind,
  type RunPatch,
} from './lib/runs';
import {
  makeRunAppendQueuedPrompt,
  makeRunAppendTurn,
  makeRunCancel,
  makeRunDrainQueuedPrompts,
  makeRunGetStatus,
  makeRunGetTurns,
  makeRunListForWorkspace,
  makeRunListTurns,
  makeRunYjsReads,
  makeRunYjsWrites,
} from './lib/runEndpointFactories';
import { bundleUrlsForWorker } from './lib/bundlePeers';
import { getLiveProject } from './lib/liveProject';

const KIND = 'trace' as const;
const runIdArg = v.id('runs');

const MAX_HTML_CHARS = 2_000_000;
// Keeps the row under the 1 MB document cap; the worker clips further to the model budget.
const MAX_DIGEST_CHARS = 500_000;
const MAX_SOURCE_URL_CHARS = 2_000;
const MAX_NOTE_CHARS = 2_000;

// User-facing mutations and queries

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    capture: traceCaptureValidator,
    // `client` kind only: defers worker dispatch and returns an upload URL so
    // the extension can attach a screenshot first (see dispatchClientRun).
    clientScreenshot: v.optional(v.boolean()),
    destination: v.union(
      v.object({ kind: v.literal('new-project'), designSystemId: v.id('designSystems') }),
      v.object({ kind: v.literal('existing-project'), projectId: v.id('projects') }),
    ),
    // Local coding agent name when running without an Anthropic key (see `localAgentTasks.ts`).
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    if (args.capture.kind === 'url') {
      if (!args.capture.url || !args.capture.url.trim()) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'url-required' });
      }
      // Fast-fail SSRF check; the worker re-checks resolved IPs and redirects at fetch time.
      const ssrf = checkUrlForSsrf(args.capture.url!, { allowPrivate: privateHostsAllowed(process.env) });
      if (!ssrf.ok) {
        throwAppError('VALIDATION', {
          resource: 'trace',
          hint: `ssrf-${ssrf.reason}`,
          message: ssrf.message ?? 'That URL cannot be captured.',
        });
      }
    } else if (args.capture.kind === 'client') {
      // Extension capture: no server fetch, so only restrict sourceUrl to http(s) for safe display.
      const digest = args.capture.digest ?? '';
      if (!digest.trim()) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'digest-required' });
      }
      if (digest.length > MAX_DIGEST_CHARS) {
        throwAppError('VALIDATION', {
          resource: 'trace',
          hint: 'digest-too-large',
          message: `Captured digest is too large (${digest.length} chars, max ${MAX_DIGEST_CHARS}).`,
        });
      }
      if (args.capture.sourceUrl) {
        if (args.capture.sourceUrl.length > MAX_SOURCE_URL_CHARS) {
          throwAppError('VALIDATION', { resource: 'trace', hint: 'source-url-too-long' });
        }
        if (!/^https?:\/\//i.test(args.capture.sourceUrl.trim())) {
          throwAppError('VALIDATION', { resource: 'trace', hint: 'source-url-bad-scheme' });
        }
      }
    } else {
      const html = args.capture.html ?? '';
      if (!html.trim()) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'html-required' });
      }
      if (html.length > MAX_HTML_CHARS) {
        throwAppError('VALIDATION', {
          resource: 'trace',
          hint: 'html-too-large',
          message: `Pasted HTML is too large (${html.length} chars, max ${MAX_HTML_CHARS}).`,
        });
      }
    }
    if (args.capture.note && args.capture.note.length > MAX_NOTE_CHARS) {
      throwAppError('VALIDATION', { resource: 'trace', hint: 'note-too-long' });
    }

    // Resolve destination DS and framework server-side.
    let designSystemId: Id<'designSystems'> | undefined;
    let framework: 'react' | 'vue';
    if (args.destination.kind === 'new-project') {
      const ds = await ctx.db.get(args.destination.designSystemId);
      if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
      if (ds!.workspaceId !== args.workspaceId) {
        throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
      }
      designSystemId = ds!._id;
      framework = ds!.framework ?? 'react';
    } else {
      const project = await getLiveProject(ctx, args.destination.projectId);
      if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
      if (project!.workspaceId !== args.workspaceId) {
        throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'project' });
      }
      const resolved = await resolveProjectDesign(ctx, project!);
      designSystemId = resolved.designSystemId;
      framework = resolved.framework;
    }

    const storedDestination =
      args.destination.kind === 'new-project'
        ? ({ kind: 'new-project' } as const)
        : ({ kind: 'existing-project', projectId: args.destination.projectId } as const);

    const now = Date.now();
    // Strip fields belonging to other capture kinds so size checks above hold.
    const note = args.capture.note?.trim() || undefined;
    const capture =
      args.capture.kind === 'url'
        ? { kind: 'url' as const, url: args.capture.url?.trim(), note }
        : args.capture.kind === 'client'
          ? {
              kind: 'client' as const,
              digest: args.capture.digest,
              sourceUrl: args.capture.sourceUrl?.trim(),
              note,
            }
          : { kind: 'html' as const, html: args.capture.html, note };
    // Defer dispatch until dispatchClientRun attaches the screenshot; worker claim skips rows without dispatchedAt.
    const deferDispatch = args.capture.kind === 'client' && !!args.clientScreenshot;
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status: 'queued',
      capture,
      destination: storedDestination,
      designSystemId,
      framework,
      queuedUserPrompts: [],
      dispatchedAt: deferDispatch ? undefined : now,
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

    if (deferDispatch) {
      const screenshotUploadUrl = await ctx.storage.generateUploadUrl();
      return { runId, screenshotUploadUrl };
    }
    return { runId };
  },
});

// Attach an optional client-uploaded screenshot and dispatch the run.
// Missing `storageId` still dispatches without a screenshot so failed uploads don't stall the run.
const SCREENSHOT_MAX_BYTES = 10 * 1024 * 1024;

export const dispatchClientRun = mutation({
  args: { runId: runIdArg, storageId: v.optional(v.id('_storage')) },
  handler: async (ctx, { runId, storageId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'trace' });
    }
    if (row.capture.kind !== 'client') {
      throwAppError('VALIDATION', { resource: 'trace', hint: 'not-client-run' });
    }
    if (row.status !== 'queued' || row.attemptId !== undefined || row.dispatchedAt !== undefined) {
      throwAppError('CONFLICT', { resource: 'trace', hint: 'already-dispatched' });
    }
    if (storageId) {
      const meta = await ctx.storage.getMetadata(storageId);
      if (!meta) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'missing-screenshot' });
      }
      if (!meta.contentType?.startsWith('image/')) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'unsupported-screenshot-type' });
      }
      if (meta.size > SCREENSHOT_MAX_BYTES) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'screenshot-too-large' });
      }
    }
    await patchRun(ctx, runId, KIND, {
      dispatchedAt: Date.now(),
      updatedAt: Date.now(),
      ...(storageId ? { screenshotStorageId: storageId } : {}),
    });
  },
});

export const cancel = makeRunCancel(KIND);

// Mirrors journeyImports.submitRefinement: appends a user turn and moves idle -> queued.
export const submitRefinement = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'trace', hint: 'refinement-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'trace', hint: 'refinement-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'trace',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status} — wait for the current build to finish.`,
      });
    }
    if (!row.projectId) {
      throwAppError('CONFLICT', { resource: 'trace', hint: 'refine-no-project' });
    }
    await appendRunTurn(ctx, runId, {
      turnIndex: (await lastRunTurnIndex(ctx, runId)) + 1,
      role: 'user',
      content: trimmed,
      kind: 'message',
    });
    await patchRun(ctx, runId, KIND, {
      status: 'queued',
      currentPhase: 'refinement_queued',
      lastError: undefined,
      updatedAt: Date.now(),
    });
  },
});

export const appendQueuedPrompt = makeRunAppendQueuedPrompt(KIND);

export const getById = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId);
    const screenshotUrl = row.screenshotStorageId
      ? await ctx.storage.getUrl(row.screenshotStorageId)
      : null;
    // Omit raw HTML/digest payloads from client reads; return only metadata.
    const capture = {
      kind: row.capture.kind,
      url: row.capture.url ?? row.capture.sourceUrl,
      note: row.capture.note,
      hasHtml: !!row.capture.html,
      hasDigest: !!row.capture.digest,
    };
    return { ...row, capture, screenshotUrl };
  },
});

export const listForWorkspace = makeRunListForWorkspace(KIND);
export const listTurns = makeRunListTurns(KIND);

// Worker-facing endpoints (service-token authenticated)

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('capturing'),
          v.literal('building'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      projectId: v.optional(v.id('projects')),
      captureTitle: v.optional(v.string()),
      queuedUserPrompts: v.optional(v.array(queuedUserPromptValidator)),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);

    if (patch.status !== undefined) {
      if (isTerminal(row.status)) {
        throwAppError('CONFLICT', {
          resource: 'trace',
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
          resource: 'trace',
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
    if (patch.captureTitle !== undefined) merged.captureTitle = patch.captureTitle;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

// Returns the full capture payload (including raw HTML/digest) for the worker.
export const getCaptureForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const screenshotUrl = run.screenshotStorageId
      ? await ctx.storage.getUrl(run.screenshotStorageId)
      : null;
    return {
      capture: run.capture,
      destination: run.destination,
      framework: run.framework,
      hasProject: run.projectId !== undefined,
      screenshotUrl,
    };
  },
});

// Same shape as journeyImports.getDsForRun; null-DS runs return an empty payload.
export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.designSystemId) {
      return {
        yaml: '',
        framework: run.framework,
        bundleExports: [] as string[],
        hasFrame: false,
        bundleJsUrl: null as string | null,
        bundleCssUrl: null as string | null,
      };
    }
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const { bundleJsUrl, bundleCssUrl } = await bundleUrlsForWorker(ctx.storage, ds!);
    return {
      // Read from the body table, not `ds.yaml`; an empty read leaves the trace agent unscoped.
      yaml: (await readDesignSystemBody(ctx, ds!)).yaml,
      framework: ds!.framework ?? 'react',
      bundleExports: ds!.bundleExports ?? [],
      hasFrame: ds!.hasFrame ?? false,
      bundleJsUrl,
      bundleCssUrl,
    };
  },
});

// Screenshot upload for headless captures

export const generateScreenshotUploadUrl = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    await requireRunOfKind(ctx, runId, KIND);
    return ctx.storage.generateUploadUrl();
  },
});

export const attachScreenshot = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    storageId: v.id('_storage'),
    title: v.optional(v.string()),
  },
  handler: async (ctx, { serviceToken, runId, storageId, title }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.screenshotStorageId && row.screenshotStorageId !== storageId) {
      await ctx.storage.delete(row.screenshotStorageId).catch(() => undefined);
    }
    await patchRun(ctx, runId, KIND, {
      screenshotStorageId: storageId,
      captureTitle: title ?? row.captureTitle,
      updatedAt: Date.now(),
    });
  },
});

export const appendTurn = makeRunAppendTurn(KIND);
export const getTurnsForRun = makeRunGetTurns(KIND);
export const drainQueuedPrompts = makeRunDrainQueuedPrompts(KIND);
export const getRunStatus = makeRunGetStatus(KIND);

export const mintProjectForRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    name: v.string(),
    goal: v.string(),
    description: v.string(),
  },
  handler: async (ctx, { serviceToken, runId, name, goal, description }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (run.projectId) return { projectId: run.projectId };
    if (!run.designSystemId) {
      throwAppError('PRECONDITION', {
        resource: 'trace',
        hint: 'no-ds-for-new-project',
        message: 'Cannot mint a new project without a resolved design system.',
      });
    }
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const dsFramework = ds!.framework ?? 'react';
    if (dsFramework !== run.framework) {
      throwAppError('VALIDATION', {
        resource: 'trace',
        hint: 'framework-mismatch',
        message: `Framework mismatch when minting project: DS is ${dsFramework}, run is ${run.framework}.`,
      });
    }
    const slug = await findAvailableProjectSlug(ctx, run.workspaceId, slugify(name));
    const shareSlug = await mintUniqueShareSlug(ctx);
    const projectId = await ctx.db.insert('projects', {
      workspaceId: run.workspaceId,
      slug,
      name,
      goal,
      description,
      designSystemId: run.designSystemId,
      version: 1,
      statesCount: 0,
      transitionsCount: 0,
      createdBy: run.userId,
      updatedAt: Date.now(),
      framework: run.framework,
      shareSlug,
      source: 'trace',
    });
    // includes-trash: the row was just made or is being seeded.
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${runId}`);
    await patchRun(ctx, runId, KIND, { projectId, updatedAt: Date.now() });
    return { projectId };
  },
});

export const { seedYjsForRun, appendYjsUpdate, flushProjectBody } = makeRunYjsWrites(KIND);
export const { listYjsIdsForRun, getYjsBytesForRun } = makeRunYjsReads(KIND);

// Internal test helpers (bypass user auth)

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    capture: v.object({
      kind: v.union(v.literal('url'), v.literal('html')),
      url: v.optional(v.string()),
      html: v.optional(v.string()),
      note: v.optional(v.string()),
    }),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: args.userId,
      status: 'queued',
      capture: args.capture,
      destination: { kind: 'new-project' },
      designSystemId: args.designSystemId,
      framework: args.framework,
      queuedUserPrompts: [],
      dispatchedAt: now,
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
      attemptId: row.attemptId ?? null,
      framework: row.framework,
      captureTitle: row.captureTitle ?? null,
      updatedAt: row.updatedAt,
    };
  },
});
