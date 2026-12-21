import { v } from '../server/runtime/values';
import { cancelRunRow } from './runFailure';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import {
  requireServiceToken,
  normalizeBearer,
  peekServiceToken,
} from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { mintFolderGrant, recordLocalFolder } from './lib/folderRelay';
import { pickedJourneyRun } from './lib/journeyPick';
import { clearServingAgentError, openLocalAgentHandoff } from './localAgentTasks';
import { readYjsIdsForProject, readYjsBytesForProject } from './lib/yjsRunReads';
import { parseOwnerRepo } from './lib/repoPath';
import { gitRepoSourceFields } from './repoSourceFields';
import { assertGitRepoSource, findServerInstallationForOwner, resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  mintUniqueShareSlug,
  slugify,
  summarizeBody,
} from './projects';
import { appendYjsRow, hasYjsRows } from './lib/yjsLog';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  lastRunTurnIndex,
  listRunTurns,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  type RunOf,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import { bundleUrlsForWorker } from './lib/bundlePeers';

// This module is the facade for `runs` rows with `kind: 'journeyImport'`.
// Function names are unchanged; every run id is checked to be this kind.
const KIND = 'journeyImport' as const;
const runIdArg = v.id('runs');

// -----------------------------------------------------------------------------
// Run lifecycle
//
//   queued ────────────────┐
//     │                    │ (survey mode only)
//     │ (single shot)      ▼
//     │                surveying ──► awaiting_pick ──► (frontend writes N
//     │                                                child rows back to
//     │                                                queued)
//     ▼
//   building ──► idle ◄────── (Phase 3 refinement chat keeps cycling)
//     │           │
//     │           ▼
//     │         done   (terminal; refinement window closed)
//     │
//     ├──► failed   (terminal-ish; user can retry by re-creating)
//     │
//     └──► cancel_requested ──► idle | failed   (cancel while the worker holds it;
//                                               otherwise `cancel` ends it directly)
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// User-facing: create / cancel / append queued prompts / mark journeys picked
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    repoSource: v.object({
      kind: v.union(
        v.literal('github'),
        v.literal('git'),
        v.literal('folder'),
      ),
      repo: v.optional(v.string()),
      ref: v.optional(v.string()),
      label: v.optional(v.string()),
      ...gitRepoSourceFields,
    }),
    // Retired. Accepted and ignored so older clients still validate.
    hostKind: v.optional(v.union(v.literal('server'), v.literal('daemon'))),
    // When set: single-shot targeted run; the worker skips survey and goes
    // straight to building. When absent: survey mode; the worker enumerates
    // candidate journeys, transitions to awaiting_pick, and waits for the
    // frontend to call markJourneysPicked.
    targetedJourney: v.optional(
      v.object({
        name: v.string(),
        summary: v.string(),
      }),
    ),
    // The user's coding agent carries out the survey and build in place of an
    // Anthropic key. Its name, for example "Claude Code". The CLI sends it
    // only when Statecraft has no key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');

    // Repo-source shape validation. Loose at the schema layer (so a future
    // resource kind doesn't need a migration), strict here so we never
    // queue a run the worker can't act on.
    if (args.repoSource.kind === 'folder') {
      // Issue #223: folder import. It needs no GitHub install and no path:
      // the user's daemon serves files on demand over the relay socket, and
      // the real path stays on their machine. All we keep is an optional
      // display `label`.
    } else if (args.repoSource.kind === 'git') {
      // Issue #207: any HTTPS git host, reached with a stored credential. The
      // host is SSRF-guarded and the credential's existence is checked here.
      // Unlike GitHub, where a public repo clones anonymously and a missing
      // install only matters for private ones, a non-GitHub host is on this
      // list only because the user connected it.
      const checked = await assertGitRepoSource(ctx, member.userId, args.repoSource, 'journey-import');
      // The checked path, so a path typed as `group/name.git` is not
      // cloned as `group/name.git.git`.
      args.repoSource = { ...args.repoSource, repoPath: checked.repoPath };
    } else if (args.repoSource.kind === 'github') {
      if (!args.repoSource.repo) {
        throwAppError('VALIDATION', { resource: 'journey-import', hint: 'github-repo-required' });
      }
      // Validate owner/name shape only. This does not require a GitHub App
      // installation here: public repos clone anonymously in the worker, so
      // gating on an install would block the common case. A private repo with
      // no install (or a suspended one) still queues, then fails in the
      // worker's clone with a friendly "install the App for private repos"
      // message; see `journey-worker/src/repoIngest/git.ts`.
      const parsedRepo = parseOwnerRepo(args.repoSource.repo);
      if (!parsedRepo) {
        throwAppError('VALIDATION', {
          resource: 'journey-import',
          hint: 'github-repo-shape',
          message: `repoSource.repo must be in "owner/name" form (got: ${args.repoSource.repo}).`,
        });
      }
    }

    // Framework / DS coherence. The worker re-checks before any project
    // creation, but failing early here saves a queue slot.
    const ds = await ctx.db.get(args.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds.workspaceId !== args.workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
    }
    const dsFramework = ds.framework ?? 'react';
    if (dsFramework !== args.framework) {
      throwAppError('VALIDATION', {
        resource: 'journey-import',
        hint: 'framework-mismatch',
        message: `Framework mismatch: design system is ${dsFramework} but run requested ${args.framework}.`,
      });
    }

    const now = Date.now();
    const status = args.targetedJourney ? 'queued' : 'queued';
    // Survey-mode runs also enter via 'queued'. The worker transitions
    // them to 'surveying' when it claims, and to 'awaiting_pick' when the
    // enumeration completes. Single-shot runs go queued -> building.
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status,
      repoSource: args.repoSource,
      designSystemId: args.designSystemId,
      framework: args.framework,
      journeys: [],
      targetedJourney: args.targetedJourney,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    // In the same transaction as the run, so the worker never claims it
    // without the handoff. Journeys picked from a survey use this handoff too.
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

// -----------------------------------------------------------------------------
// Folder-import rendezvous (issue #223)
//
// The daemon on the user's machine serves the chosen folder's files to the
// agent worker over a run-scoped relay socket. Two independent sides connect to
// the always-on relay, which bridges them by `runId`:
//
//   - the serve side (the user's daemon) authenticates with a short-lived
//     rendezvous secret minted here (user-JWT gated, run-ownership checked);
//   - the worker side authenticates with its `journey:run` service token plus
//     the run's current `attemptId`.
//
// The relay does not trust either side blindly. It calls `_verifyFolderRelay`
// (via `POST /api/folder-relay/verify`) for each side and only bridges a
// serve+worker pair that name the same run and each verify. One user's
// worker can never be paired to another user's daemon socket.
// -----------------------------------------------------------------------------

// User-JWT gated. Called by the daemon (through the desktop bridge) right
// before it dials the relay. Verifies the caller owns this folder-import run,
// mints a fresh rendezvous secret, stores only its hash on the row, and hands
// back the plaintext + the relay endpoint exactly once.
export const authorizeFolderServe = mutation({
  // `localPath` is Local mode only: the daemon records the folder's path and
  // the worker reads it directly, with no relay. See `recordLocalFolder`.
  args: { runId: runIdArg, localPath: v.optional(v.string()) },
  handler: async (ctx, { runId, localPath }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Any workspace member could read the run, but only its owner may serve
    // files from their own machine for it — bind the serve grant to userId.
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'journey-import' });
    }
    if (localPath !== undefined) {
      const fields = recordLocalFolder(row, 'journey-import', localPath);
      await patchRun(ctx, runId, KIND, { ...fields, updatedAt: Date.now() });
      return { runId, direct: true as const };
    }
    // Folder-kind / not-terminal / relay-configured checks + secret minting are
    // shared with DS import — see convex/lib/folderRelay.ts.
    const grant = await mintFolderGrant(row, 'journey-import');
    await patchRun(ctx, runId, KIND, {
      folderRendezvous: { secretHash: grant.secretHash, expiresAt: grant.expiresAt },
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

// The relay's per-side verify (`_verifyFolderRelay`) lives in
// convex/folderRelay.ts.

export const cancel = mutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    // A held row gets `cancel_requested` and the worker stops at its next turn
    // boundary. A row no worker holds is ended here. See `cancelRunRow`.
    await cancelRunRow(ctx, row);
  },
});

// Phase 3 — refinement. After a build lands in `idle` the user can type a
// follow-up instruction; we append it as a turn and flip the run back to
// `queued` so the next worker poll re-claims it. The worker detects
// refinement at claim time by observing the existing `projectId` and skips
// project mint, hydrates its local Y.Doc with prior yjsUpdates, and runs
// the agent with a refinement prompt that includes the current state.
//
// Distinct from `appendQueuedPrompt` (Phase 4) — that's for queueing
// instructions during an active build. Refinement is post-build only.
export const submitRefinement = mutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'refinement-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'refinement-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status} — wait for the current build to finish.`,
      });
    }
    if (!row.projectId) {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'refine-no-project',
        message: 'Refinement only works on runs that successfully minted a project.',
      });
    }
    // Find the next turnIndex by counting the existing turns. Cheaper than
    // an order-desc fetch since we already need a row count for the count
    // display, but we don't expose it on the public surface yet — keep it
    // local.
    const nextIdx = (await lastRunTurnIndex(ctx, runId)) + 1;
    await appendRunTurn(ctx, runId, {
      turnIndex: nextIdx,
      role: 'user',
      content: trimmed,
      kind: 'message',
    });
    // A coding agent that stopped after the last build left its error on the
    // handoff. Clear it, or the worker fails the refinement before a new
    // agent starts.
    await clearServingAgentError(ctx, runId);
    await patchRun(ctx, runId, KIND, {
      status: 'queued',
      currentPhase: 'refinement_queued',
      // Clear any lastError from a prior failed refinement so the run row
      // doesn't keep displaying a stale error banner while the new attempt
      // is running.
      lastError: undefined,
      updatedAt: Date.now(),
    });
  },
});

export const appendQueuedPrompt = mutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'prompt-empty' });
    if (trimmed.length > 4_000) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'prompt-too-long' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    const now = Date.now();
    const id = `qup_${now}_${Math.random().toString(36).slice(2, 10)}`;
    const next = row.queuedUserPrompts.concat({
      id,
      text: trimmed,
      ts: now,
      consumedAt: undefined,
    });
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: next,
      updatedAt: now,
    });
    return { promptId: id };
  },
});

// User picks N journeys from a survey parent's `journeys[]`. We spawn one
// child run per pick (each in `queued` status, ready for the worker to claim)
// and flip the parent to `idle` (refinement is on the children, not the
// parent). Picks are by `journeys[].id`; unknown ids throw.
export const markJourneysPicked = mutation({
  args: {
    parentRunId: runIdArg,
    journeyIds: v.array(v.string()),
  },
  handler: async (ctx, { parentRunId, journeyIds }) => {
    if (journeyIds.length === 0) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'no-journeys-picked' });
    const parent = await requireRunOfKind(ctx, parentRunId, KIND);
    await requireMembership(ctx, parent.workspaceId, 'editor');
    if (parent.status !== 'awaiting_pick') {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'pick-wrong-status',
        message: `Run is in ${parent.status} (must be awaiting_pick).`,
      });
    }

    const idSet = new Set(journeyIds);
    const unknown = [...idSet].filter(
      (id) => !parent.journeys.some((j) => j.id === id),
    );
    if (unknown.length > 0) {
      throwAppError('VALIDATION', {
        resource: 'journey-import',
        hint: 'unknown-journey-ids',
        message: `Unknown journey id(s): ${unknown.join(', ')}.`,
      });
    }

    const now = Date.now();
    const childRunIds: Id<'runs'>[] = [];
    for (const j of parent.journeys) {
      if (!idSet.has(j.id)) continue;
      const childRunId = await insertRun<typeof KIND>(ctx, {
        kind: KIND,
        ...pickedJourneyRun(parent, parentRunId, j, now),
      });
      childRunIds.push(childRunId);
    }

    // Patch parent: mark which journeys were picked + record the child run
    // id on each pick + flip status to 'done' (parent has nothing more to do
    // — child runs hold the conversation now).
    const pickedById = new Map<string, Id<'runs'>>();
    {
      let i = 0;
      for (const j of parent.journeys) {
        if (idSet.has(j.id)) pickedById.set(j.id, childRunIds[i++]);
      }
    }
    const nextJourneys = parent.journeys.map((j) =>
      idSet.has(j.id)
        ? { ...j, picked: true, childRunId: pickedById.get(j.id) }
        : { ...j, picked: false },
    );
    await patchRun(ctx, parentRunId, KIND, {
      journeys: nextJourneys,
      status: 'done',
      updatedAt: now,
    });
    // The builds use the survey's coding agent handoff, if it has one. Clear
    // what the survey's agent reported when it stopped, so a new agent can
    // take the builds.
    await clearServingAgentError(ctx, parentRunId);
    return { childRunIds };
  },
});

// -----------------------------------------------------------------------------
// Queries — frontend / read-side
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
  args: {
    workspaceId: v.id('workspaces'),
    // Pagination cap; defaults to 50 which is plenty for the dashboard. The
    // frontend can paginate via creation-time cursors later if needed.
    limit: v.optional(v.number()),
  },
  handler: async (ctx, { workspaceId, limit }) => {
    await requireMembership(ctx, workspaceId);
    const rows = await listWorkspaceRuns(ctx, workspaceId, KIND, Math.min(limit ?? 50, 200));
    return rows;
  },
});

export const listTurns = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return [];
    await requireMembership(ctx, row.workspaceId);
    const turns = await listRunTurns(ctx, runId);
    return turns;
  },
});

// -----------------------------------------------------------------------------
// Worker-facing mutations (service-token authenticated)
//
// All of these take a `serviceToken` argument that the worker reads from its
// environment. The user-level identity flows from the run row's stamped
// `userId` (set at run-create time when the editor user was authenticated).
// -----------------------------------------------------------------------------

// General-purpose worker patch. The worker uses this to:
// - update currentPhase as it works
// - set projectId once it mints a project
// - transition status (building → idle / done / failed / awaiting_pick)
// - record lastError when something fails
// - drain queuedUserPrompts (mark consumedAt) at turn boundaries
// - record/replace journeys[] when survey mode finishes enumeration
//
// All fields are optional so the worker can patch one thing at a time. Status
// transitions are validated against a small allowlist (no jumps to 'queued'
// from a non-queued state etc.).
export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('building'),
          v.literal('surveying'),
          v.literal('awaiting_pick'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      projectId: v.optional(v.id('projects')),
      journeys: v.optional(
        v.array(
          v.object({
            id: v.string(),
            name: v.string(),
            summary: v.string(),
            keyFiles: v.array(v.string()),
            estStateCount: v.number(),
            picked: v.boolean(),
            childRunId: v.optional(runIdArg),
          }),
        ),
      ),
      // Used to mark consumedAt on previously-queued user prompts. The
      // worker reads `row.queuedUserPrompts`, decides which to drain, then
      // sends the full new array back here.
      queuedUserPrompts: v.optional(
        v.array(
          v.object({
            id: v.string(),
            text: v.string(),
            ts: v.number(),
            consumedAt: v.optional(v.number()),
          }),
        ),
      ),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);

    // Status-transition guards. The worker should never bring a row back
    // to 'queued' (that's a user action of re-creating) and should never
    // ride past a terminal state.
    if (patch.status !== undefined) {
      const terminal = row.status === 'done' || row.status === 'failed';
      if (terminal) {
        throwAppError('CONFLICT', {
          resource: 'journey-import',
          hint: 'terminal-state',
          message: `Cannot transition out of terminal state ${row.status}.`,
        });
      }
      // cancel_requested takes precedence: from cancel_requested the worker
      // is only allowed to land on 'idle' or 'failed' (not back to building).
      if (
        row.status === 'cancel_requested' &&
        patch.status !== 'idle' &&
        patch.status !== 'failed' &&
        patch.status !== 'done'
      ) {
        throwAppError('CONFLICT', {
          resource: 'journey-import',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only idle/failed/done are allowed (got ${patch.status}).`,
        });
      }
    }

    const merged: Partial<RunOf<typeof KIND>> = {
      updatedAt: Date.now(),
    };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.projectId !== undefined) merged.projectId = patch.projectId;
    if (patch.journeys !== undefined) merged.journeys = patch.journeys;
    if (patch.queuedUserPrompts !== undefined)
      merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

// Worker-authenticated query for the DS YAML associated with a run.
// `getYamlByIds` requires user-level membership auth, which the worker
// doesn't have — so we wrap it with a service-token check + skip the
// membership check (the run row already encodes which workspace and user
// the worker is acting on behalf of).
export const getDsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const { bundleJsUrl, bundleCssUrl } = await bundleUrlsForWorker(ctx.storage, ds);
    const dsBody = await readDesignSystemBody(ctx, ds);
    return {
      yaml: dsBody.yaml,
      framework: ds.framework ?? 'react',
      bundleExports: ds.bundleExports ?? [],
      // Whether the DS's manifest declares a frame wrapper (stamped at
      // publish time). The journey agent uses this to avoid reproducing
      // app-wide base styles the canvas already applies via the frame.
      // Defaults false for rows published before the column / without a frame.
      hasFrame: ds.hasFrame ?? false,
      // Bundle download URLs the worker uses for the Phase-3 post-flight
      // headless render check. Null when this DS has no published bundle
      // yet (rare for the live source kind that journey-import targets,
      // but possible for `kind: none` / `css` DSes).
      bundleJsUrl,
      bundleCssUrl,
      // Repo-relative path to the manifest that builds this DS. The journey
      // agent's deterministic chrome pre-read roots its candidate paths at
      // this file's directory: for a Vue app living in `ui/` or `frontend/`
      // inside a larger repo, root-relative candidates find nothing at all,
      // and the agent starts with no layout source in context. This comes
      // from declared config rather than a heuristic. Null for rows
      // published before the column.
      manifestPath: ds.manifestPath ?? null,
    };
  },
});

// Worker-facing action that returns a fresh GitHub App installation access
// token for the run's repo. Service-token gated. Installation tokens expire
// in 1 hour; caching lives in `convex/githubApp.ts` and is transparent to
// callers. The worker only ever sees plaintext tokens, never ciphertext or
// the App's private key.
//
// Return contract — kept compatible with the prior OAuth-token shape so the
// worker's `requiresReconnect` branch still surfaces a usable error:
//   - null                                       → no installation matches
//                                                  the run's repo owner
//   - { accessToken: null, requiresReconnect: true }
//                                                → installation exists but
//                                                  is suspended
//   - { accessToken: string, requiresReconnect: false, scope: 'installation' }
//                                                → token ready to use
//
// In-scope-but-not-this-repo case (selected install with a repo subset that
// excludes the requested repo) intentionally still returns a token: GitHub
// will 404 on the clone, surfacing as a normal clone error. Adding a pre-
// flight check here would mean another network call per run for little gain.
export const getRepoCredentialForRun = action({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: {
      userId: Id<'users'>;
      repoRef: RepoRef | null;
    } = await ctx.runQuery(internal.journeyImports._resolveRunForRepoCredential, {
      serviceToken,
      runId,
    });
    // Read-only (issue #210 Finding 4): journey-import only clones.
    //
    // `scopeToRepo: false` is deliberate and is the one place the import family
    // differs from the outbound one. An install-wide read token preserves the
    // long-standing in-scope-but-not-this-repo → clone-404 → "install the App"
    // path; failing here instead would swap an actionable message for a vaguer
    // one. A leaked token still can't write.
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'read', metadata: 'read' },
      scopeToRepo: false,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const run = await requireRunOfKind(ctx, runId, KIND);
    return { userId: run.userId, repoRef: toRepoRef(run.repoSource) };
  },
});

export const _findInstallationForOwner = internalQuery({
  args: { userId: v.id('users'), accountLogin: v.string() },
  handler: async (ctx, { userId, accountLogin }) => {
    const owner = accountLogin.toLowerCase();
    const rows = await ctx.db
      .query('githubInstallations')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    return rows.find((r) => r.accountLogin.toLowerCase() === owner) ?? null;
  },
});

/** An installation on the owner that another account on this server made. */
export const _findServerInstallationForOwner = internalQuery({
  args: { userId: v.id('users'), accountLogin: v.string() },
  handler: async (ctx, { userId, accountLogin }) =>
    findServerInstallationForOwner(ctx, userId, accountLogin),
});

// Worker-scoped: drain unconsumed queuedUserPrompts. Returns the prompts
// to inject into the agent's next-turn user message and marks them with
// `consumedAt` so two worker polls (or a re-run) don't double-inject. The
// mutation is idempotent: calling twice in a row returns an empty array
// the second time.
//
// Called by the agent loop between turns (after writing tool_results,
// before the next messages.create). See Phase 4 plan.
export const drainQueuedPrompts = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    const now = Date.now();
    const drained = row.queuedUserPrompts.filter((p) => p.consumedAt === undefined);
    if (drained.length === 0) {
      return { drained: [] as Array<{ id: string; text: string; ts: number }> };
    }
    const next = row.queuedUserPrompts.map((p) =>
      p.consumedAt === undefined ? { ...p, consumedAt: now } : p,
    );
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: next,
      updatedAt: now,
    });
    return {
      drained: drained.map((p) => ({ id: p.id, text: p.text, ts: p.ts })),
    };
  },
});

// Worker-scoped lightweight status read. Used at turn boundaries to check
// for `cancel_requested` without re-fetching the entire run row (which
// includes the journeys[] array — potentially large in survey runs).
export const getRunStatus = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS };
    return {
      status: row.status,
      // Count of queued (unconsumed) prompts — lets the worker decide
      // whether to bother calling drainQueuedPrompts.
      queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
    };
  },
});

// Worker-scoped hydration of a run's project Y.Doc, split into a metadata
// query plus a chunked bytes query. Used by Phase 3 refinement: when a
// refinement run is claimed, the worker lists the update ids in creation
// order, then fetches the bytes in chunks. Each Convex query stays under the
// 16 MB per-execution read limit; a single all-at-once fetch would throw
// "Too many bytes read" on a heavily-edited project. The worker applies the
// updates in order, then makes its appends. Without hydration the new
// appends record no left-origin and the CRDT places them at unpredictable
// positions in the canvas's state ordering. Service-token gated, bypassing
// the user-auth gate on `yjsUpdates:listIdsForProject`.
export const listYjsIdsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return [];
    return readYjsIdsForProject(ctx, run.projectId);
  },
});

export const getYjsBytesForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    ids: v.array(v.id('yjsUpdates')),
  },
  handler: async (ctx, { serviceToken, runId, ids }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return [];
    return readYjsBytesForProject(ctx, run.projectId, ids);
  },
});


// Worker-scoped fetch of a run's transcript turns. Used by Phase 3
// refinement to pluck the latest user/message turn (the refinement prompt)
// at the start of a refinement run.
export const getTurnsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('journey:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
    }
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

// Append a transcript turn. The worker calls this after each agent
// message/tool-use/tool-result so the frontend's read-only transcript stays
// live. `turnIndex` is worker-supplied (0-based, monotonically increasing
// per run); the table's `by_run` compound index orders correctly.
export const appendTurn = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    turnIndex: v.number(),
    role: v.union(
      v.literal('user'),
      v.literal('assistant'),
      v.literal('system'),
      v.literal('tool'),
    ),
    content: v.string(),
    kind: v.union(
      v.literal('message'),
      v.literal('tool_use'),
      v.literal('tool_result'),
      v.literal('phase'),
    ),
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
// Worker-facing project + yjs materialization mutations.
//
// All three skip user-level auth (the user already passed the entitlement
// gate at run-create time; the worker acts under elevated service-token
// trust but on behalf of the run's stamped userId).
// -----------------------------------------------------------------------------

// Mint a Statecraft project on behalf of the run's user. Returns the new
// `projectId`. The worker should call this once at the start of building,
// then call `seedYjsForRun` to materialize the empty body into a Y.Doc
// snapshot, then start appending state/transition updates via
// `appendYjsUpdate`.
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
    if (run.projectId) {
      // Idempotent on retry: if the worker already minted a project for
      // this run, return it instead of creating a duplicate.
      return { projectId: run.projectId };
    }
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const dsFramework = ds.framework ?? 'react';
    if (dsFramework !== run.framework) {
      throwAppError('VALIDATION', {
        resource: 'journey-import',
        hint: 'framework-mismatch',
        message: `Framework mismatch when minting project: DS is ${dsFramework}, run is ${run.framework}.`,
      });
    }
    const slug = await findAvailableProjectSlug(
      ctx,
      run.workspaceId,
      slugify(name),
    );
    const shareSlug = await mintUniqueShareSlug(ctx);

    // Provenance: PR-review-spawned children carry `prReviewParentId`. Look
    // it up so the new project is tagged with `source: 'pr-review'` plus
    // the PR coordinates, which the editor's project card uses to render
    // a PR badge linking out to GitHub. Plain journey-import runs (no
    // parent) get `source: 'journey-import'`.
    let source: 'journey-import' | 'pr-review' = 'journey-import';
    let prContext: Doc<'projects'>['prContext'];
    if (run.prReviewParentId) {
      const parent = await getRunOfKind(ctx, run.prReviewParentId, 'prReview');
      if (parent) {
        source = 'pr-review';
        prContext = {
          repo: parent.repo,
          prNumber: parent.prNumber,
          provider: parent.provider,
          host: parent.host,
        };
      } else {
        // The parent PR-review row was deleted between spawn and mint.
        // Falling back to 'journey-import' is correct (no PR badge to
        // render), but log loudly because this should be rare — likely
        // a manual data cleanup or a bug elsewhere.
        console.warn(
          `[mintProjectForRun] prReviewParentId ${run.prReviewParentId} not found for run ${run._id}; falling back to source='journey-import'.`,
        );
      }
    }

    const projectId = await ctx.db.insert('projects', {
      workspaceId: run.workspaceId,
      slug,
      name,
      goal,
      description,
      designSystemId: run.designSystemId,
      version: 1,
      // The worker populates states/transitions via yjs updates during the run;
      // the body is not persisted (issue #196). `flushProjectBody` (called from
      // `ProjectMutator.flushBody` in the worker's terminal `finally` block)
      // refreshes these Home-list counts from the final projection.
      statesCount: 0,
      transitionsCount: 0,
      createdBy: run.userId,
      updatedAt: Date.now(),
      framework: run.framework,
      shareSlug,
      source,
      prContext,
    });
    // Seed the collaborative log at mint (issue #196) so the project's yjs log
    // is non-empty before the agent appends any update, the same guarantee
    // `projects.create` gives manually-created projects. The body is empty at
    // mint, so this is an empty (but valid) snapshot; the worker's subsequent
    // `appendYjsUpdate` calls build on top of it. `seedYjsForRun` then becomes
    // an idempotent no-op (its empty-log guard sees this row).
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${runId}`);
    // Patch the run so subsequent worker calls and the frontend can find
    // the project.
    await patchRun(ctx, runId, KIND, { projectId, updatedAt: Date.now() });
    return { projectId };
  },
});

// Seed an empty-but-valid initial Y.Doc snapshot into `yjsUpdates`. Idempotent.
// The worker calls this after `mintProjectForRun`. Since #196 `mint` already
// seeds the log, this is normally a guarded no-op; it stays as a defensive
// fallback for a mint that somehow left the log empty. An empty snapshot is
// correct: the agent's subsequent `appendYjsUpdate` calls build the real
// content on top of it, and the body no longer exists.
export const seedYjsForRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) throwAppError('PRECONDITION', { resource: 'journey-import', hint: 'no-project-yet' });
    const project = await ctx.db.get(run.projectId);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    if (await hasYjsRows(ctx, project._id)) return { seeded: false };

    await insertSeedSnapshotRow(ctx, project, '', `agent:${runId}`);
    return { seeded: true };
  },
});

// Append a y.js update produced by the worker's local Y.Doc. The worker
// captures update bytes via `observe_update_v1` after every `transact_mut`
// and forwards them here. `clientId` is hardcoded to `agent:<runId>` so the
// frontend's echo-suppression doesn't drop user-side edits made concurrently.
export const appendYjsUpdate = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    bytes: v.bytes(),
  },
  handler: async (ctx, { serviceToken, runId, bytes }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) throwAppError('PRECONDITION', { resource: 'journey-import', hint: 'no-project-yet' });
    await appendYjsRow(ctx, {
      projectId: run.projectId,
      clientId: `agent:${runId}`,
      bytes,
      kind: 'update',
    });
  },
});

// Refresh the denormalized Home-list counts on the `projects` row from the
// run's final doc projection. `appendYjsUpdate` only writes binary deltas to
// `yjsUpdates`; the Home list query reads counts off the `projects` row, so
// without this the freshly-imported project shows "0 states · 0 transitions"
// until the editor's debounced checkpoint catches up. The worker calls this
// once in its terminal `finally` block (see ProjectMutator.flushBody), passing
// the full body JSON — since issue #196 (Phase 4) the body is no longer
// persisted; we only derive the counts from it. The `body` arg is kept so the
// worker's call stays the same.
export const flushProjectBody = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    body: v.string(),
  },
  handler: async (ctx, { serviceToken, runId, body }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return { flushed: false };
    await ctx.db.patch(run.projectId, {
      ...summarizeBody(body),
      updatedAt: Date.now(),
    });
    return { flushed: true };
  },
});

// -----------------------------------------------------------------------------
// Dev-only: get a run's status from the Convex CLI without user auth.
//
//   npx convex run journeyImports:_devGetStatus '{"runId":"<id>"}'
//
// Returns null if the run doesn't exist, otherwise a compact status payload.
// Use this from a Monitor until-loop to wait for a terminal state in smoke
// tests:
//
//   until [[ "$(npx convex run journeyImports:_devGetStatus '{"runId":"<id>"}' \
//     | grep status | grep -oE 'idle|done|failed')" ]]; do sleep 2; done
//
// Remove (or gate behind admin auth) once Phase 1d exposes per-run status
// via the existing `getById` query under user auth.
// -----------------------------------------------------------------------------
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
      updatedAt: row.updatedAt,
    };
  },
});

// Dev helper — list the N most-recently-created runs, with a compact
// status. Useful for picking up the runId of "the latest" run when
// investigating a fresh PR-review or smoke test.
//
//   npx convex run journeyImports:_devListRecent '{"limit":5}'
export const _devListRecent = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const rows: RunOf<typeof KIND>[] = [];
    for await (const r of ctx.db.query('runs').order('desc')) {
      if (r.kind === KIND) rows.push(r);
      if (rows.length >= (limit ?? 5)) break;
    }
    return rows.map((r) => ({
      _id: r._id,
      createdAt: r._creationTime,
      status: r.status,
      currentPhase: r.currentPhase ?? null,
      projectId: r.projectId ?? null,
      targetedJourney: r.targetedJourney ?? null,
      prReviewParentId: r.prReviewParentId ?? null,
    }));
  },
});

// Dev-only dump of every turn for one run. Mirrors `_devGetStatus`. Use
// from `npx convex run` when investigating an agent run without going
// through the auth-gated `listTurns` query.
//
//   npx convex run journeyImports:_devListTurns '{"runId":"<id>"}'
export const _devListTurns = internalQuery({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const turns = await listRunTurns(ctx, runId);
    return turns.map((t) => ({
      turnIndex: t.turnIndex,
      role: t.role,
      kind: t.kind,
      content: t.content,
      ts: t.ts,
    }));
  },
});

// -----------------------------------------------------------------------------
// Dev-only: seed a queued run from the Convex CLI for smoke tests.
//
//   npx convex run journeyImports:_devCreateRun --args '{
//     "workspaceId": "...",
//     "userId": "...",
//     "designSystemId": "...",
//     "framework": "react",
//     "repoSource": { "kind": "github", "repo": "owner/name" },
//     "targetedJourney": { "name": "Test", "summary": "Smoke test" }
//   }'
//
// Bypasses requireMembership / assertWorkspaceWritable because `convex run`
// has no authenticated user. Internal mutation — not callable from clients.
// REMOVE this once Phase 1d's frontend route can seed runs via the normal
// `create` mutation.
// -----------------------------------------------------------------------------
// -----------------------------------------------------------------------------
// Dev-only: submit a refinement prompt from the Convex CLI for smoke tests.
// Bypasses user-auth like `_devCreateRun`. Same shape as the user-facing
// `submitRefinement` minus the membership / entitlement checks.
// -----------------------------------------------------------------------------
export const _devSubmitRefinement = internalMutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'refinement-empty' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.status !== 'idle') {
      throwAppError('CONFLICT', {
        resource: 'journey-import',
        hint: 'refine-not-idle',
        message: `Run is in ${row.status}, expected idle.`,
      });
    }
    if (!row.projectId) {
      throwAppError('CONFLICT', { resource: 'journey-import', hint: 'refine-no-project' });
    }
    const existingTurnsNext = (await lastRunTurnIndex(ctx, runId)) + 1;
    await appendRunTurn(ctx, runId, {
      turnIndex: existingTurnsNext,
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
    return { ok: true };
  },
});

// -----------------------------------------------------------------------------
// Dev-only: queue a live-intervention prompt from the Convex CLI for smoke
// tests. Bypasses user-auth like `_devCreateRun`. Mirrors the user-facing
// `appendQueuedPrompt` minus the membership check.
// -----------------------------------------------------------------------------
export const _devAppendQueuedPrompt = internalMutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'journey-import', hint: 'prompt-empty' });
    const row = await requireRunOfKind(ctx, runId, KIND);
    const now = Date.now();
    const id = `qup_${now}_${Math.random().toString(36).slice(2, 10)}`;
    const next = row.queuedUserPrompts.concat({
      id,
      text: trimmed,
      ts: now,
      consumedAt: undefined,
    });
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: next,
      updatedAt: now,
    });
    return { promptId: id };
  },
});

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    designSystemId: v.id('designSystems'),
    framework: v.union(v.literal('react'), v.literal('vue')),
    repoSource: v.object({
      kind: v.literal('github'),
      repo: v.optional(v.string()),
      ref: v.optional(v.string()),
    }),
    targetedJourney: v.optional(
      v.object({
        name: v.string(),
        summary: v.string(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: args.userId,
      status: 'queued',
      repoSource: args.repoSource,
      designSystemId: args.designSystemId,
      framework: args.framework,
      journeys: [],
      targetedJourney: args.targetedJourney,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    return { runId };
  },
});
