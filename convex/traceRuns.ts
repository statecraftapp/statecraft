// Trace (issue #225) rebuilds a live web page as a frame in the user's own
// design system.
//
// It is the inbound sibling of the outbound proposal/export agents and a
// close cousin of journey-import. A trace run (a `runs` row with
// `kind: 'trace'`) carries a capture intent
// (a URL for server-side headless render, or pasted HTML for private pages)
// plus a destination (mint a new project, or append a frame to an existing
// one). The journey-worker claims the row, captures the page into a
// computed-DOM digest plus screenshot, and runs the same extract agent
// journey-import uses, so the page comes out re-expressed in the workspace's
// DS components and tokens rather than a clone of the source's look, and
// materializes live via the Y.Doc path.
//
// The worker-facing surface (update / appendTurn / mint / seed / append /
// flush / listYjsIds / getYjsBytes / drainQueuedPrompts / getRunStatus /
// getTurns) mirrors `journeyImports` argument-for-argument on purpose: the
// worker reuses ProjectMutator and the agent loop unchanged, pointed at these
// functions via a run-surface adapter (see services/journey-worker/src/trace).
//
// Lifecycle:  queued → capturing → building → idle ⇄ (refinement) → done
//                                     │
//                                     ├─ failed
//                                     └─ cancel_requested → idle | failed

import { v } from 'convex/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { cancelRunRow } from './runFailure';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import {
  requireServiceToken,
  normalizeBearer,
  peekServiceToken,
} from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readYjsIdsForProject, readYjsBytesForProject } from './lib/yjsRunReads';
import { resolveProjectDesign } from './lib/outboundRun';
import { checkUrlForSsrf, privateHostsAllowed } from './lib/ssrfGuard';
import { readDesignSystemBody } from './lib/designSystemBodies';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  mintUniqueShareSlug,
  slugify,
  summarizeBody,
} from './projects';
import { appendYjsRow, hasYjsRows } from './lib/yjsLog';
import { queuedUserPromptValidator, traceCaptureValidator } from './runFields';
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
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';

// A trace run is a `runs` row with `kind: 'trace'`. This module is its public
// facade: the editor's, the extension's and the worker's `traceRuns:*` paths
// are unchanged, and every run id is checked to be this kind.
const KIND = 'trace' as const;
const runIdArg = v.id('runs');

const MAX_HTML_CHARS = 2_000_000; // ~2 MB of pasted markup, generous but capped.
// The extension-built digest is stored on the row (Convex 1 MB doc cap), so
// keep it comfortably under that alongside the other columns. The worker
// re-clips it to the model's budget; this is just the persistence guard.
const MAX_DIGEST_CHARS = 500_000;
const MAX_SOURCE_URL_CHARS = 2_000;
const MAX_NOTE_CHARS = 2_000;

// -----------------------------------------------------------------------------
// User-facing: create / cancel / refine + reads
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    capture: traceCaptureValidator,
    // `client` kind only: when true the caller (extension) will upload a
    // screenshot before the run starts. We defer worker dispatch and hand back
    // an upload URL so the screenshot is attached first — see dispatchClientRun.
    clientScreenshot: v.optional(v.boolean()),
    destination: v.union(
      // Mint a new single-frame project against the chosen DS.
      v.object({ kind: v.literal('new-project'), designSystemId: v.id('designSystems') }),
      // Append a frame to an already-open project (DS + framework inherited).
      v.object({ kind: v.literal('existing-project'), projectId: v.id('projects') }),
    ),
    // The name of the user's coding agent, when it builds the frame in place
    // of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    // -- Validate the capture intent -----------------------------------------
    if (args.capture.kind === 'url') {
      if (!args.capture.url || !args.capture.url.trim()) {
        throwAppError('VALIDATION', { resource: 'trace', hint: 'url-required' });
      }
      // SSRF fast-fail on the literal URL. The worker re-checks the resolved
      // address + every redirect hop at fetch time (DNS rebinding etc.).
      const ssrf = checkUrlForSsrf(args.capture.url!, { allowPrivate: privateHostsAllowed(process.env) });
      if (!ssrf.ok) {
        throwAppError('VALIDATION', {
          resource: 'trace',
          hint: `ssrf-${ssrf.reason}`,
          message: ssrf.message ?? 'That URL cannot be captured.',
        });
      }
    } else if (args.capture.kind === 'client') {
      // Extension-built digest. Nothing is fetched server-side, so there is no
      // SSRF surface here: the browser already did the capture. `sourceUrl`
      // is stored for display only and never dereferenced, but we still keep
      // it to http(s) so a stray `javascript:`/`data:` value cannot reach the
      // run header as a live link.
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

    // -- Resolve the destination's DS + framework (never client-trusted) -----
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
      const project = await ctx.db.get(args.destination.projectId);
      if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
      if (project!.workspaceId !== args.workspaceId) {
        throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'project' });
      }
      const resolved = await resolveProjectDesign(ctx, project!);
      designSystemId = resolved.designSystemId;
      framework = resolved.framework;
    }

    // Normalize the stored destination: the chosen DS is persisted in the
    // top-level `designSystemId` field, so the new-project variant carries no
    // extra data (matches the schema's `{ kind: 'new-project' }`).
    const storedDestination =
      args.destination.kind === 'new-project'
        ? ({ kind: 'new-project' } as const)
        : ({ kind: 'existing-project', projectId: args.destination.projectId } as const);

    const now = Date.now();
    // Persist only the fields valid for the chosen kind. Each kind's body was
    // size-validated above (url / html / digest are per-kind), but the args
    // carry all of them, so storing them verbatim would let a `{kind:'url'}`
    // request smuggle an unvalidated ~1 MB `html`/`digest`. Normalizing to the
    // kind keeps the caps meaningful.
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
    // Client (extension) captures that carry a screenshot defer dispatch: the
    // caller uploads the PNG to the returned URL, then calls dispatchClientRun,
    // so the worker never claims the row before the screenshot is attached (it
    // feeds the model as multimodal grounding). Every other path is claimable
    // now. The claim skips a row with no `dispatchedAt`.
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

// Attach a client-uploaded screenshot (optional) and dispatch the worker. The
// second half of the two-step `create({ clientScreenshot: true })` flow used by
// the browser extension: the run sits `queued` but undispatched until this runs,
// so the screenshot is in place before the worker claims it. A missing
// `storageId` (the extension's upload failed) still dispatches, degraded and
// without a screenshot, rather than leaving the run stuck forever.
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
    // Only a still-queued, never-claimed, not-yet-dispatched run is
    // dispatchable here. A replay after this call, or a call for a run that was
    // claimable from create, is refused.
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

// Post-build refinement — mirrors journeyImports.submitRefinement. Appends a
// user turn and flips idle→queued so the worker re-claims; the worker detects
// refinement by observing an existing projectId + prior states and re-runs the
// extract loop with the current project state in context.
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

export const appendQueuedPrompt = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'trace', hint: 'prompt-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'trace', hint: 'prompt-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    const now = Date.now();
    const id = `qup_${now}_${Math.random().toString(36).slice(2, 10)}`;
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: row.queuedUserPrompts.concat({ id, text: trimmed, ts: now, consumedAt: undefined }),
      updatedAt: now,
    });
    return { promptId: id };
  },
});

export const getById = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId);
    const screenshotUrl = row.screenshotStorageId
      ? await ctx.storage.getUrl(row.screenshotStorageId)
      : null;
    // Never return the raw pasted HTML / extension digest to the client: both
    // can be large and the UI only needs the shape. Elide the body, keep the
    // metadata (incl. the extension capture's source URL, shown in the header).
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
// Worker-facing (service-token authenticated). Argument shapes mirror
// `journeyImports` so the worker reuses ProjectMutator + the agent loop.
// -----------------------------------------------------------------------------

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
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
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
    if (patch.projectId !== undefined) merged.projectId = patch.projectId;
    if (patch.captureTitle !== undefined) merged.captureTitle = patch.captureTitle;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

// The worker reads what to capture and where to send it. Elides nothing here,
// since the worker needs the full capture body (incl. pasted HTML).
export const getCaptureForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireTraceScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    // For the `client` (extension) kind the screenshot is already stored at
    // create time; hand the worker a URL so it can fetch the bytes and feed
    // them to the model as grounding (the url/html paths screenshot later).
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

// DS projection for a run — same shape as journeyImports.getDsForRun so the
// worker's parseDs path is identical. Null-DS (plain-HTML) runs return a
// minimal payload the worker treats as "no scope".
export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireTraceScope(ctx, serviceToken);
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
    const bundleJsUrl = ds!.bundleStorageId ? await ctx.storage.getUrl(ds!.bundleStorageId) : null;
    const bundleCssUrl = ds!.bundleCssStorageId ? await ctx.storage.getUrl(ds!.bundleCssStorageId) : null;
    return {
      // Read through the body table, never `ds.yaml`: the bodies moved off the
      // row in e68c516. This is the component allow-list the trace agent is
      // scoped by, so an empty read produces an unscoped run rather than a
      // cosmetic miss.
      yaml: (await readDesignSystemBody(ctx, ds!)).yaml,
      framework: ds!.framework ?? 'react',
      bundleExports: ds!.bundleExports ?? [],
      hasFrame: ds!.hasFrame ?? false,
      bundleJsUrl,
      bundleCssUrl,
    };
  },
});

// -- Screenshot storage (headless-capture path) ------------------------------
// The worker uploads the page screenshot so the run route can show a
// side-by-side "source vs rebuilt" preview. Two steps mirroring projectImages:
// mint an upload URL, POST the PNG to it, then attach the returned storageId.

export const generateScreenshotUploadUrl = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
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
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Replace an earlier screenshot from a prior attempt (best-effort delete).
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

export const getTurnsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireTraceScope(ctx, serviceToken);
    if (!(await getRunOfKind(ctx, runId, KIND))) return [];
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

export const drainQueuedPrompts = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    const now = Date.now();
    const drained = row.queuedUserPrompts.filter((p) => p.consumedAt === undefined);
    if (drained.length === 0) return { drained: [] as Array<{ id: string; text: string; ts: number }> };
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: row.queuedUserPrompts.map((p) =>
        p.consumedAt === undefined ? { ...p, consumedAt: now } : p,
      ),
      updatedAt: now,
    });
    return { drained: drained.map((p) => ({ id: p.id, text: p.text, ts: p.ts })) };
  },
});

export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireTraceScope(ctx, serviceToken);
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS };
    return {
      status: row.status,
      queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
    };
  },
});

// -- Project + yjs materialization (mirrors journeyImports) -------------------

export const mintProjectForRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    name: v.string(),
    goal: v.string(),
    description: v.string(),
  },
  handler: async (ctx, { serviceToken, runId, name, goal, description }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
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
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${runId}`);
    await patchRun(ctx, runId, KIND, { projectId, updatedAt: Date.now() });
    return { projectId };
  },
});

export const seedYjsForRun = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) throwAppError('PRECONDITION', { resource: 'trace', hint: 'no-project-yet' });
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
    if (!run.projectId) throwAppError('PRECONDITION', { resource: 'trace', hint: 'no-project-yet' });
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

export const listYjsIdsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireTraceScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return [];
    return readYjsIdsForProject(ctx, run.projectId);
  },
});

export const getYjsBytesForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg, ids: v.array(v.id('yjsUpdates')) },
  handler: async (ctx, { serviceToken, runId, ids }) => {
    await requireTraceScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return [];
    return readYjsBytesForProject(ctx, run.projectId, ids);
  },
});

// Shared read-side service-token guard (queries can't mutate lastUsedAt).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function requireTraceScope(ctx: any, serviceToken: string) {
  const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (!resolved.scopes.includes('journey:run')) {
    throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
  }
}

// -----------------------------------------------------------------------------
// Dev helpers (bypass user auth for `npx convex run` smoke tests).
// -----------------------------------------------------------------------------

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
