// PR-review runs: one row per `(workspaceId, provider, repo, prNumber)`, created
// via `POST /api/pr-reviews/run` (`backend/http.ts`). The worker surveys the PR
// diff for affected journeys and spawns one `journeyImport` child run per journey.
// Re-runs on subsequent pushes upsert the row, bump `headSha`, and reset to `queued`.
//
// Status machine:
//   queued → cloning_repo → surveying → [building_ds →] rendering → done | failed
//   (`cancel_requested` is permitted from any non-terminal state.)

import { v } from '../server/runtime/values';
import { openLocalAgentHandoff } from './localAgentTasks';
import { localSingleUserEnabled } from './localUser';
import { cancelRunRow } from './runFailure';
import { internal } from './_generated/api';
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { normalizeBearer, peekLiveRunToken, peekRunToken, requireRunToken } from './serviceTokens';
import {
  resolveBearerToken,
  peekBearerToken,
} from './workspaceApiTokens';
import { throwAppError } from './lib/appErrors';
import { githubOwnerOf, parseOwnerRepo, parseRepoPath } from './lib/repoPath';
import { checkGitHostForSsrf, normalizeGitHost, gitHostOptions } from './lib/ssrfGuard';
import { findGithubTokenConnection, findServerInstallationForOwner, resolveRepoCredential } from './lib/gitCredential';
import { prReviewProviderKey } from './lib/prReviewKey';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  deleteDesignSystemBody,
  readDesignSystemBody,
  writeDesignSystemBody,
} from './lib/designSystemBodies';
import { ensureAttemptId as ensureAttemptIdCore } from './lib/attemptId';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  newAttemptId,
  patchRun,
  requireRunOfKind,
  type RunOf,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import {
  makeRunCancel,
  makeRunGetById,
  makeRunGetTurns,
  makeRunListForWorkspace,
  makeRunListTurns,
} from './lib/runEndpointFactories';
import { bundleUrlsForWorker } from './lib/bundlePeers';
import { checkoutRelativePath, prReviewChildSource } from './lib/prReviewChildSource';
import { keepEndedPreview, keepPreviewAtRunEnd } from './lib/prReviewEphemeral';
import { readYjsBytesForProject, readYjsIdsForProject } from './lib/yjsRunReads';
import { getLiveProject, liveProjectsIn } from './lib/liveProject';

// This module is the facade for `runs` rows with `kind: 'prReview'`. Function
// names are unchanged; every run id is checked to be this kind. Its children
// are `journeyImport` and `dsImport` rows.
const KIND = 'prReview' as const;
const runIdArg = v.id('runs');

// Error codes embedded as `[code]` prefixes and mapped to HTTP statuses in
// `backend/http.ts`. Codes are part of the HTTP contract; message text is
// user-facing. `STALE_ATTEMPT` is caught by the worker itself (`processRun.ts`)
// so a superseded attempt exits cleanly.

export const ERROR_CODES = {
  TOKEN_NOT_FOUND: 'token_not_found',
  TOKEN_NOT_RECOGNIZED: 'token_not_recognized',
  TOKEN_MISSING_SCOPE: 'token_missing_scope',
  INVALID_REPO: 'invalid_repo',
  INVALID_PR_NUMBER: 'invalid_pr_number',
  INVALID_HEAD_SHA: 'invalid_head_sha',
  INVALID_BASE_SHA: 'invalid_base_sha',
  SCOPE_TOO_LONG: 'scope_too_long',
  DS_SLUG_REQUIRED: 'ds_slug_required',
  DS_NOT_FOUND: 'ds_not_found',
  GH_NOT_CONNECTED: 'gh_not_connected',
  GH_INSUFFICIENT_SCOPE: 'gh_insufficient_scope',
  STALE_ATTEMPT: 'stale_attempt',
  RUN_NOT_FOUND: 'run_not_found',
  RUN_NOT_IN_WORKSPACE: 'run_not_in_workspace',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

// Unanchored match up to the first newline so backend stack-trace wrappers
// around thrown errors are stripped before returning user-facing messages.
const ERROR_PREFIX_RE = /\[([a-z_]+)\]\s*([^\n]*)/;

function err(code: ErrorCode, message: string): Error {
  return new Error(`[${code}] ${message}`);
}

// Exported so `backend/http.ts` can extract `[code]` without duplicating the regex.
export function parseErrorCode(message: string): {
  code: ErrorCode | null;
  cleanMessage: string;
} {
  const m = ERROR_PREFIX_RE.exec(message);
  if (!m) return { code: null, cleanMessage: message };
  return { code: m[1] as ErrorCode, cleanMessage: m[2].trim() };
}

const MAX_SCOPE_LEN = 4000;

// HTTP-entry internal mutations for `/api/pr-reviews/run` (`backend/http.ts`).
// Internal so browsers cannot bypass HTTP rate limits or bearer-token checks;
// split into token resolve + create so the handler returns distinct HTTP statuses.

export const _resolveTokenForHttp = internalMutation({
  args: { bearerToken: v.string() },
  handler: async (ctx, { bearerToken }) => {
    const resolved = await resolveBearerToken(ctx, normalizeBearer(bearerToken));
    if (!resolved) return null;
    return { tokenId: resolved.tokenId };
  },
});

/**
 * Validate a PR-review repo argument and confirm the token's owner can reach it.
 * Returns the normalized repo path so callers store the exact checked value.
 */
async function assertPrReviewRepoAccess(
  ctx: MutationCtx,
  args: {
    userId: Id<'users'>;
    repo: string;
    provider: 'github' | 'gitlab' | undefined;
    host: string | undefined;
  },
): Promise<string> {
  const provider = args.provider ?? 'github';
  const trimmedRepo = args.repo.trim();

  if (provider === 'github') {
    // GitHub really is exactly two segments. See lib/repoPath.ts on why this
    // stays strict while the other arm does not.
    if (!parseOwnerRepo(trimmedRepo)) {
      throw err(ERROR_CODES.INVALID_REPO, `repo must be in "owner/name" form (got: ${trimmedRepo})`);
    }
    const repoOwner = githubOwnerOf(trimmedRepo)!;
    const installs = await ctx.db
      .query('githubInstallations')
      .withIndex('by_user', (q) => q.eq('userId', args.userId))
      .collect();
    const matched = installs.find(
      (i) => i.accountLogin.toLowerCase() === repoOwner.toLowerCase(),
    );
    // PR review only reads, so a GitHub personal access token serves it as
    // well as an install does. The install still goes first at run time
    // (`resolveRepoCredential`).
    const ghToken = await findGithubTokenConnection(ctx, args.userId);
    if (ghToken && !ghToken.requiresReconnect && (!matched || matched.suspendedAt != null)) {
      return trimmedRepo;
    }
    // An installation someone else on the server made serves them too.
    if ((!matched || matched.suspendedAt != null) && (await findServerInstallationForOwner(ctx, args.userId, repoOwner))) {
      return trimmedRepo;
    }
    if (!matched) {
      // A server with no GitHub App configured offers only a token.
      throw err(
        ERROR_CODES.GH_NOT_CONNECTED,
        process.env.GITHUB_APP_SLUG
          ? `The user who made this token has no GitHub access to "${repoOwner}". Install the GitHub App on it, or add a personal access token, under Account → Integrations → GitHub access. Then try again.`
          : `The user who made this token has no GitHub access to "${repoOwner}". Add a personal access token under Account → Integrations → GitHub access. Then try again.`,
      );
    }
    if (matched.suspendedAt != null) {
      throw err(
        ERROR_CODES.GH_INSUFFICIENT_SCOPE,
        `Statecraft's GitHub App installation on "${repoOwner}" is suspended. Re-enable it on GitHub and retry.`,
      );
    }
    return trimmedRepo;
  }

  // GitLab: nested groups are legal, and access comes from a stored credential
  // rather than an App install.
  const parsed = parseRepoPath(trimmedRepo);
  if (!parsed) {
    throw err(
      ERROR_CODES.INVALID_REPO,
      `repo must be a project path like group/project (got: ${trimmedRepo})`,
    );
  }
  const host = normalizeGitHost(args.host ?? 'gitlab.com');
  if (!host || !checkGitHostForSsrf(host, { ...gitHostOptions(process.env), allowSsh: false }).ok) {
    throw err(ERROR_CODES.INVALID_REPO, `host is not a usable git host (got: ${args.host})`);
  }
  const connections = await ctx.db
    .query('gitConnections')
    .withIndex('by_user_host', (q) => q.eq('userId', args.userId).eq('host', host))
    .collect();
  const usable = connections.find(
    (c) =>
      !c.requiresReconnect &&
      (c.scopeKind === 'host' || c.repoPath === parsed.path),
  );
  if (!usable) {
    throw err(
      ERROR_CODES.GH_NOT_CONNECTED,
      `The user who minted this token hasn't connected ${host} to Statecraft, or their credential needs reconnecting. Add it under Account → Integrations and retry.`,
    );
  }
  return parsed.path;
}

export const _createFromHttp = internalMutation({
  args: {
    tokenId: v.id('workspaceApiTokens'),
    repo: v.string(),
    prNumber: v.number(),
    baseSha: v.string(),
    headSha: v.string(),
    scope: v.optional(v.string()),
    designSystemSlug: v.optional(v.string()),
    // `buildMode: 'runner'` uses an ephemeral DS pre-built on the CI runner via
    // `mintEphemeralPublishToken` + `statecraft publish`, so the worker skips
    // its own DS build. Absent / `'worker'` runs worker-side `dsDiffCheck`.
    buildMode: v.optional(v.union(v.literal('worker'), v.literal('runner'))),
    ephemeralDesignSystemId: v.optional(v.id('designSystems')),
    ephemeralDesignSystemSlug: v.optional(v.string()),
    // Absent defaults to github.com for backwards compatibility with existing Action payloads.
    provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
    host: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const token = await ctx.db.get(args.tokenId);
    if (!token) throw err(ERROR_CODES.TOKEN_NOT_FOUND, 'Token not found');
    if (!token.scopes.includes('pr-review:run')) {
      throw err(ERROR_CODES.TOKEN_MISSING_SCOPE, 'Token lacks pr-review:run scope');
    }
    const trimmedRepo = await assertPrReviewRepoAccess(ctx, {
      userId: token.createdBy,
      repo: args.repo,
      provider: args.provider,
      host: args.host,
    });
    if (!Number.isInteger(args.prNumber) || args.prNumber <= 0) {
      throw err(ERROR_CODES.INVALID_PR_NUMBER, 'prNumber must be a positive integer');
    }
    if (!/^[0-9a-f]{7,40}$/i.test(args.headSha)) {
      throw err(ERROR_CODES.INVALID_HEAD_SHA, 'headSha must look like a git SHA');
    }
    if (!/^[0-9a-f]{7,40}$/i.test(args.baseSha)) {
      throw err(ERROR_CODES.INVALID_BASE_SHA, 'baseSha must look like a git SHA');
    }
    if (args.scope !== undefined && args.scope.length > MAX_SCOPE_LEN) {
      throw err(
        ERROR_CODES.SCOPE_TOO_LONG,
        `scope must be ${MAX_SCOPE_LEN} characters or less (got ${args.scope.length})`,
      );
    }

    // Require an explicit DS slug (from `statecraft.yaml` or Action input)
    // rather than auto-picking a workspace DS.
    const trimmed = (args.designSystemSlug ?? '').trim();
    if (!trimmed) {
      throw err(
        ERROR_CODES.DS_SLUG_REQUIRED,
        'Design-system slug is required. Either add `slug: <your-ds-slug>` to your repo\'s statecraft.yaml, or pass `design-system: <slug>` in the Action inputs.',
      );
    }
    const designSystem = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', token.workspaceId).eq('slug', trimmed),
      )
      .unique();
    if (!designSystem) {
      throw err(
        ERROR_CODES.DS_NOT_FOUND,
        `Design system with slug "${trimmed}" not found in this workspace.`,
      );
    }

    // Verify the runner-built ephemeral DS belongs to this workspace and still
    // has a matching unclaimed `pendingPrReview` marker.
    const buildMode = args.buildMode ?? 'worker';
    let ephemeralDsRow: Doc<'designSystems'> | null = null;
    if (buildMode === 'runner') {
      if (!args.ephemeralDesignSystemId) {
        throw err(
          ERROR_CODES.DS_NOT_FOUND,
          'buildMode=runner requires ephemeralDesignSystemId',
        );
      }
      ephemeralDsRow = await ctx.db.get(args.ephemeralDesignSystemId);
      if (!ephemeralDsRow) {
        throw err(
          ERROR_CODES.DS_NOT_FOUND,
          `Ephemeral design system ${args.ephemeralDesignSystemId} not found`,
        );
      }
      if (ephemeralDsRow.workspaceId !== token.workspaceId) {
        throw err(
          ERROR_CODES.DS_NOT_FOUND,
          'Ephemeral design system is not in this token\'s workspace',
        );
      }
      // Pending → claimed transition. If `pendingPrReview` is absent the row
      // was either claimed by a prior run or hand-edited; either way it's
      // not a fresh ephemeral and we refuse to take it over.
      if (!ephemeralDsRow.pendingPrReview) {
        throw err(
          ERROR_CODES.DS_NOT_FOUND,
          'Ephemeral design system has no pending PR-review claim (already linked, expired, or hand-edited)',
        );
      }
      if (
        ephemeralDsRow.pendingPrReview.repo !== trimmedRepo ||
        ephemeralDsRow.pendingPrReview.prNumber !== args.prNumber ||
        !ephemeralDsRow.pendingPrReview.headSha.startsWith(args.headSha) &&
          !args.headSha.startsWith(ephemeralDsRow.pendingPrReview.headSha)
      ) {
        throw err(
          ERROR_CODES.DS_NOT_FOUND,
          'Ephemeral design system\'s pending claim doesn\'t match this run\'s repo/PR/headSha',
        );
      }
    }

    return await upsertPrReviewRun(ctx, {
      workspaceId: token.workspaceId,
      userId: token.createdBy,
      tokenId: token._id,
      repo: trimmedRepo,
      provider: args.provider,
      host: args.host,
      prNumber: args.prNumber,
      baseSha: args.baseSha,
      headSha: args.headSha,
      scope: args.scope,
      designSystem,
      buildMode,
      ephemeralDsRow,
    });
  },
});

/**
 * Create the review's run, or requeue the one this change already has. Shared
 * by the CI route (`_createFromHttp`) and `statecraft pr-review`
 * (`createLocal`), so a review looks the same in the app either way.
 */
async function upsertPrReviewRun(
  ctx: MutationCtx,
  p: {
    workspaceId: Id<'workspaces'>;
    userId: Id<'users'>;
    tokenId?: Id<'workspaceApiTokens'>;
    repo: string;
    provider?: 'github' | 'gitlab';
    host?: string;
    prNumber: number;
    baseSha: string;
    headSha: string;
    scope?: string;
    designSystem: Doc<'designSystems'>;
    buildMode: 'worker' | 'runner';
    ephemeralDsRow: Doc<'designSystems'> | null;
    localCheckout?: { path: string; baseRef: string; manifestPath?: string };
  },
): Promise<{ runId: Id<'runs'>; reused: boolean }> {
    const now = Date.now();
    const framework = p.designSystem.framework ?? 'react';

    // Upsert by `(workspace, provider, repo, prNumber)` so GitHub PRs and GitLab
    // MRs on identically-named repos do not collide. `prReviewProviderKey` collapses
    // `'github'` to `undefined` to match legacy rows. Only `prReview` rows carry
    // `repo` + `prNumber`, so the index matches no other kind.
    const existingRow = await ctx.db
      .query('runs')
      .withIndex('by_workspace_provider_repo_pr', (q) =>
        q
          .eq('workspaceId', p.workspaceId)
          .eq('provider', prReviewProviderKey(p.provider))
          .eq('repo', p.repo)
          .eq('prNumber', p.prNumber),
      )
      .unique();
    const existing = existingRow?.kind === KIND ? existingRow : null;

    if (existing) {
      // Carry forward last run's surveyedJourneys into previousJourneys so
      // the survey agent can reuse slugs on this push. previewLinks is reset,
      // since those are per-attempt.
      const previousJourneys = existing.previewLinks.map((l) => ({
        slug: l.slug,
        projectId: l.projectId,
      }));
      const next = newAttemptId(now);
      // v2 runner-build path: pre-populate the build outputs so the worker
      // skips its own build branch entirely. Worker mode keeps the existing
      // (undefined → worker decides post-survey) behaviour.
      const runnerBuildPatch =
        p.buildMode === 'runner' && p.ephemeralDsRow
          ? {
              buildMode: 'runner' as const,
              dsBuildStatus: 'done' as const,
              dsRowOverrideId: p.ephemeralDsRow._id,
              dsBuildChildId: undefined,
            }
          : { buildMode: 'worker' as const };
      await patchRun(ctx, existing._id, KIND, {
        status: 'queued',
        currentPhase: 'requeued',
        headSha: p.headSha,
        baseSha: p.baseSha,
        scope: p.scope,
        designSystemId: p.designSystem._id,
        framework,
        previousJourneys,
        surveyedJourneys: [],
        notRenderedJourneys: undefined,
        previewLinks: [],
        queuedUserPrompts: [],
        localCheckout: p.localCheckout,
        lastError: undefined,
        attemptId: next,
        updatedAt: now,
        ...runnerBuildPatch,
      });
      // Claim the ephemeral DS for this run (link parent → ds row, clear
      // pending marker so the cron sweep doesn't delete it).
      if (p.buildMode === 'runner' && p.ephemeralDsRow) {
        await ctx.db.patch(p.ephemeralDsRow._id, {
          prReviewRunId: existing._id,
          pendingPrReview: undefined,
        });
      }
      return { runId: existing._id, reused: true as const };
    }

    const runnerBuildFields =
      p.buildMode === 'runner' && p.ephemeralDsRow
        ? {
            buildMode: 'runner' as const,
            dsBuildStatus: 'done' as const,
            dsRowOverrideId: p.ephemeralDsRow._id,
          }
        : { buildMode: 'worker' as const };
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: p.workspaceId,
      userId: p.userId,
      createdByTokenId: p.tokenId,
      repo: p.repo,
      // Must go through the same key the lookup above uses, or a row written
      // here stops matching itself on the next push.
      provider: prReviewProviderKey(p.provider),
      host: p.host,
      prNumber: p.prNumber,
      baseSha: p.baseSha,
      headSha: p.headSha,
      scope: p.scope,
      designSystemId: p.designSystem._id,
      framework,
      status: 'queued',
      currentPhase: 'created',
      surveyedJourneys: [],
      previousJourneys: [],
      previewLinks: [],
      queuedUserPrompts: [],
      attemptId: newAttemptId(now),
      createdAt: now,
      localCheckout: p.localCheckout,
      updatedAt: now,
      ...runnerBuildFields,
    });
    // Claim the ephemeral DS for this new run.
    if (p.buildMode === 'runner' && p.ephemeralDsRow) {
      await ctx.db.patch(p.ephemeralDsRow._id, {
        prReviewRunId: runId,
        pendingPrReview: undefined,
      });
    }
    return { runId, reused: false as const };
}

/**
 * Start a review of a checkout on this machine: `statecraft pr-review`.
 *
 * Local mode only, because the worker reads the checkout's folder itself. The
 * run is the same `prReview` row the CI route makes, keyed the same way, so
 * the app shows it the same. `prNumber` is the change's number when it has
 * one, or 0 for local changes with no pull request.
 *
 * `codingAgent` hands the survey and the renders to the user's coding agent
 * in place of an Anthropic key. See `localAgentTasks.ts`.
 */
export const createLocal = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    repo: v.string(),
    prNumber: v.optional(v.number()),
    baseRef: v.string(),
    baseSha: v.string(),
    headSha: v.string(),
    checkoutPath: v.string(),
    designSystemSlug: v.string(),
    scope: v.optional(v.string()),
    codingAgent: v.optional(v.string()),
    // The design system's `statecraft.yaml`, relative to the checkout. Absent
    // means the checkout root.
    manifestPath: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const member = await requireMembership(ctx, args.workspaceId, 'editor');
    if (!localSingleUserEnabled()) {
      throwAppError('PRECONDITION', {
        resource: 'pr-review',
        hint: 'local-mode-only',
        message: 'statecraft pr-review works in Local mode. On a team server, PR reviews start from CI.',
      });
    }
    const repo = args.repo.trim();
    if (!parseRepoPath(repo)) {
      throwAppError('VALIDATION', {
        resource: 'pr-review',
        hint: 'repo',
        message: `The repository must be a path like owner/name (got: ${repo}).`,
      });
    }
    const prNumber = args.prNumber ?? 0;
    if (!Number.isInteger(prNumber) || prNumber < 0) {
      throwAppError('VALIDATION', { resource: 'pr-review', hint: 'pr-number', message: 'The pull request number must be a whole number.' });
    }
    for (const sha of [args.baseSha, args.headSha]) {
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
        throwAppError('VALIDATION', { resource: 'pr-review', hint: 'sha', message: `"${sha}" is not a git commit.` });
      }
    }
    const checkoutPath = args.checkoutPath.trim();
    if (!checkoutPath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(checkoutPath)) {
      throwAppError('VALIDATION', { resource: 'pr-review', hint: 'path', message: 'The checkout path must be absolute.' });
    }
    if (args.scope !== undefined && args.scope.length > MAX_SCOPE_LEN) {
      throwAppError('VALIDATION', { resource: 'pr-review', hint: 'scope-too-long' });
    }
    const manifestPath = args.manifestPath === undefined ? undefined : checkoutRelativePath(args.manifestPath);
    if (manifestPath === null) {
      throwAppError('VALIDATION', {
        resource: 'pr-review',
        hint: 'manifest-path',
        message: 'The manifest must be a file inside the checkout, such as packages/ui/statecraft.yaml.',
      });
    }
    const slug = args.designSystemSlug.trim();
    const designSystem = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) => q.eq('workspaceId', args.workspaceId).eq('slug', slug))
      .unique();
    if (!designSystem) {
      throwAppError('NOT_FOUND', {
        resource: 'design-system',
        message: `No design system with slug "${slug}" in this workspace.`,
      });
    }
    const result = await upsertPrReviewRun(ctx, {
      workspaceId: args.workspaceId,
      userId: member.userId,
      repo,
      prNumber,
      baseSha: args.baseSha,
      headSha: args.headSha,
      scope: args.scope,
      designSystem,
      buildMode: 'worker',
      ephemeralDsRow: null,
      localCheckout: {
        path: checkoutPath,
        baseRef: args.baseRef.trim(),
        ...(manifestPath && manifestPath !== 'statecraft.yaml' ? { manifestPath } : {}),
      },
    });
    if (args.codingAgent) {
      await openLocalAgentHandoff(ctx, {
        runId: result.runId,
        userId: member.userId,
        workspaceId: args.workspaceId,
        agentName: args.codingAgent,
      });
    }
    return result;
  },
});

/**
 * The review's status for `statecraft pr-review`, signed in as the user. The
 * same fields the CI route's poll returns (`pollStatusByToken`).
 */
export const localStatus = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId, 'viewer');
    return {
      status: row.status,
      currentPhase: row.currentPhase ?? null,
      previewLinks: row.previewLinks,
      lastError: row.lastError ?? null,
      surveyedJourneyCount: row.surveyedJourneys.length,
      notRenderedJourneys: row.notRenderedJourneys ?? [],
      updatedAt: row.updatedAt,
      workspaceId: row.workspaceId,
      dsBuildStatus: row.dsBuildStatus ?? null,
    };
  },
});

// PR-review v2 runner-side build flow: CI calls
// `POST /api/pr-reviews/mint-ephemeral-publish-token` to get a 45-min
// `bundle:publish` token bound via `boundDesignSystemId` to a fresh ephemeral
// DS row, runs `statecraft publish`, then POSTs `/api/pr-reviews/run` with
// `buildMode: 'runner'` and `ephemeralDesignSystemId`.

// Deterministic suffix so a re-mint for the same push collides idempotently
// (same input → same suffix → same slug → cleanup path is the same). Uses
// the first 4 bytes of SHA-256(prNumber:headSha) as 8 hex chars. Collisions
// across PRs are vanishingly rare for our scale; `findAvailableDsSlug`
// handles the residual case by appending `-2` etc.
async function ephemeralSlugSuffix(
  prNumber: number,
  headSha: string,
): Promise<string> {
  const data = new TextEncoder().encode(`${prNumber}:${headSha}`);
  const buf = await crypto.subtle.digest('SHA-256', data);
  const view = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < 4; i++) out += view[i].toString(16).padStart(2, '0');
  return out;
}

// Token-mint helper. Mirrors the inline crypto in
// `designSystemImports.ts::mintPublishTokenForRun`: same format, scope,
// hash. Returns plaintext + hash so the caller can write the row with
// `boundDesignSystemId` set.
async function mintBundlePublishTokenPlaintext(): Promise<{
  plaintext: string;
  tokenHash: string;
}> {
  const TOKEN_PREFIX = 'sck_';
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const plaintext =
    TOKEN_PREFIX +
    btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const hashBuf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(plaintext),
  );
  const view = new Uint8Array(hashBuf);
  let tokenHash = '';
  for (const b of view) tokenHash += b.toString(16).padStart(2, '0');
  return { plaintext, tokenHash };
}

// Find an unused slug in the workspace by appending `-2`, `-3`, etc. Same
// shape as `backend/designSystemImports.ts::findAvailableDsSlug`; duplicated
// rather than imported to keep the cross-file dependency surface small for
// this trivial helper.
async function findAvailableEphemeralSlug(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
  base: string,
): Promise<string> {
  const baseSlug = base || 'design-system-pr';
  let candidate = baseSlug;
  let n = 2;
  for (let i = 0; i < 100; i++) {
    const hit = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', workspaceId).eq('slug', candidate),
      )
      .unique();
    if (!hit) return candidate;
    candidate = `${baseSlug}-${n++}`;
  }
  throwAppError('INTERNAL', { message: `Could not find an available slug for '${base}'.` });
}

const EPHEMERAL_TOKEN_TTL_MS = 45 * 60 * 1000;
const PENDING_PR_REVIEW_TTL_MS = 30 * 60 * 1000;

export const _mintEphemeralPublishTokenFromHttp = internalMutation({
  args: {
    tokenId: v.id('workspaceApiTokens'),
    repo: v.string(),
    prNumber: v.number(),
    headSha: v.string(),
    designSystemSlug: v.string(),
    provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
    host: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const token = await ctx.db.get(args.tokenId);
    if (!token) throw err(ERROR_CODES.TOKEN_NOT_FOUND, 'Token not found');
    if (!token.scopes.includes('pr-review:run')) {
      throw err(ERROR_CODES.TOKEN_MISSING_SCOPE, 'Token lacks pr-review:run scope');
    }

    const trimmedRepo = await assertPrReviewRepoAccess(ctx, {
      userId: token.createdBy,
      repo: args.repo,
      provider: args.provider,
      host: args.host,
    });
    if (!Number.isInteger(args.prNumber) || args.prNumber <= 0) {
      throw err(ERROR_CODES.INVALID_PR_NUMBER, 'prNumber must be a positive integer');
    }
    if (!/^[0-9a-f]{7,40}$/i.test(args.headSha)) {
      throw err(ERROR_CODES.INVALID_HEAD_SHA, 'headSha must look like a git SHA');
    }

    const canonicalSlug = args.designSystemSlug.trim();
    if (!canonicalSlug) {
      throw err(
        ERROR_CODES.DS_SLUG_REQUIRED,
        'designSystemSlug (canonical) is required for the ephemeral DS to be parented on the right design system',
      );
    }
    const canonical = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', token.workspaceId).eq('slug', canonicalSlug),
      )
      .unique();
    if (!canonical) {
      throw err(
        ERROR_CODES.DS_NOT_FOUND,
        `Design system with slug "${canonicalSlug}" not found in this workspace`,
      );
    }

    const now = Date.now();
    const suffix = await ephemeralSlugSuffix(args.prNumber, args.headSha);
    const targetSlug = `${canonicalSlug}-pr-${suffix}`;

    // Idempotent retry. The action might call mint twice (network blip, GH
    // job re-run, etc.). If a pending row already exists for the same
    // (workspace, slug) and its `pendingPrReview` matches this request and
    // hasn't expired, reuse the row and mint a fresh token. Otherwise fall
    // through to a new insert (with collision suffix if the slug is taken
    // by an unrelated row).
    const existingRow = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', token.workspaceId).eq('slug', targetSlug),
      )
      .unique();
    let ephemeralDsId: Id<'designSystems'>;
    let actualSlug: string;
    if (
      existingRow &&
      existingRow.pendingPrReview &&
      existingRow.pendingPrReview.repo === trimmedRepo &&
      // Provider is part of the match for the same reason it's in the run
      // index: without it a re-mint could cross-claim a row pending for the
      // same path + number on the other host. Same key function as the run
      // index, so the two can't disagree about what "github" is.
      prReviewProviderKey(existingRow.pendingPrReview.provider) ===
        prReviewProviderKey(args.provider) &&
      existingRow.pendingPrReview.prNumber === args.prNumber &&
      (existingRow.pendingPrReview.headSha.startsWith(args.headSha) ||
        args.headSha.startsWith(existingRow.pendingPrReview.headSha)) &&
      existingRow.pendingPrReview.expiresAt > now
    ) {
      ephemeralDsId = existingRow._id;
      actualSlug = existingRow.slug;
      // Extend the pending window so a slow runner still finishes inside TTL.
      await ctx.db.patch(existingRow._id, {
        pendingPrReview: {
          ...existingRow.pendingPrReview,
          headSha: args.headSha,
          expiresAt: now + PENDING_PR_REVIEW_TTL_MS,
        },
      });
    } else {
      // Fresh insert. The slug-collision case (different PR happened to hash
      // to the same suffix) is handled by `findAvailableEphemeralSlug`.
      actualSlug = existingRow
        ? await findAvailableEphemeralSlug(ctx, token.workspaceId, targetSlug)
        : targetSlug;
      // Minimal `yaml` that satisfies `yamlIsLiveSource` (see
      // `backend/lib/liveSource.ts`). `statecraft publish`
      // overwrites this whole field with the customer's actual manifest
      // content via `publishLiveManifestViaToken`.
      ephemeralDsId = await ctx.db.insert('designSystems', {
        workspaceId: token.workspaceId,
        name: `[PR-review] ${canonical.name} (pr #${args.prNumber})`,
        slug: actualSlug,
        createdBy: token.createdBy,
        updatedAt: now,
        framework: canonical.framework,
        isEphemeral: true,
        pendingPrReview: {
          repo: trimmedRepo,
          provider: prReviewProviderKey(args.provider),
          host: args.host,
          prNumber: args.prNumber,
          headSha: args.headSha,
          expiresAt: now + PENDING_PR_REVIEW_TTL_MS,
        },
      });
      await writeDesignSystemBody(ctx, ephemeralDsId, {
        yaml: 'source:\n  live: true\n',
      });
    }

    // Mint a fresh bundle:publish token bound to this exact ephemeral row.
    // Even if the runner is killed mid-flight and a future re-mint reuses
    // the same `ephemeralDsId`, each mint gets a new token (the old one
    // ages out at 45 min): re-minting on retry is meant to be safe and cheap.
    const { plaintext, tokenHash } = await mintBundlePublishTokenPlaintext();
    const expiresAt = now + EPHEMERAL_TOKEN_TTL_MS;
    const tokenId = await ctx.db.insert('workspaceApiTokens', {
      workspaceId: token.workspaceId,
      createdBy: token.createdBy,
      name: `[auto] PR-review publish — pr #${args.prNumber} (${args.headSha.slice(0, 7)})`,
      tokenHash,
      scopes: ['bundle:publish'],
      createdAt: now,
      expiresAt,
      boundDesignSystemId: ephemeralDsId,
    });

    return {
      token: plaintext,
      tokenId,
      designSystemId: ephemeralDsId,
      slug: actualSlug,
      expiresAt,
    };
  },
});

// -----------------------------------------------------------------------------
// User-facing queries, surfaced via the editor's PR Reviews route (v2) and
// by the GitHub Action when it polls for terminal status.
// -----------------------------------------------------------------------------

export const getById = makeRunGetById(KIND);
export const listForWorkspace = makeRunListForWorkspace(KIND);
export const listTurns = makeRunListTurns(KIND);

// Public-token poll target for the GitHub Action: returns the run's terminal
// status + preview links without requiring a user session. Auth is by bearer
// token (same `sck_` token the Action used to create the run). The token's
// workspace must own the run.
export const pollStatusByToken = query({
  args: {
    bearerToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { bearerToken, runId }) => {
    const token = await peekBearerToken(ctx, normalizeBearer(bearerToken));
    if (!token) throw err(ERROR_CODES.TOKEN_NOT_RECOGNIZED, 'Token not recognized');
    if (!token.scopes.includes('pr-review:run')) {
      throw err(ERROR_CODES.TOKEN_MISSING_SCOPE, 'Token lacks pr-review:run scope');
    }
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    if (row.workspaceId !== token.workspaceId) {
      // Don't leak existence across workspaces.
      throw err(ERROR_CODES.RUN_NOT_IN_WORKSPACE, 'Run not found in this workspace');
    }
    return {
      status: row.status,
      currentPhase: row.currentPhase ?? null,
      previewLinks: row.previewLinks,
      lastError: row.lastError ?? null,
      surveyedJourneyCount: row.surveyedJourneys.length,
      notRenderedJourneys: row.notRenderedJourneys ?? [],
      updatedAt: row.updatedAt,
      // The Action needs `workspaceId` to construct
      // `/w/{workspaceId}/p/{projectId}` URLs for the PR comment.
      workspaceId: row.workspaceId,
      // DS-build rollup so the Action's sticky-comment writer can render a
      // "Design system build failed" branch with the upstream error instead
      // of a generic "PR review failed" line. `dsBuildStatus` is undefined
      // when the diff didn't touch DS source; the Action treats undefined +
      // 'done' as equivalent for the success path.
      dsBuildStatus: row.dsBuildStatus ?? null,
    };
  },
});

export const cancel = makeRunCancel(KIND);

// Token-authed cancel, mirrors `pollStatusByToken`. The GitHub Action calls
// this from a SIGTERM/SIGINT trap in run.sh so a workflow-level "Cancel"
// click in the GitHub UI propagates back to Statecraft instead of leaking
// an in-flight run that nobody is watching anymore. Auth is the same `sck_`
// workspace token the Action used to create the run. It must carry the
// `pr-review:run` scope and own the run's workspace.
export const cancelByToken = mutation({
  args: {
    bearerToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { bearerToken, runId }) => {
    const resolved = await resolveBearerToken(ctx, normalizeBearer(bearerToken));
    if (!resolved) {
      throw err(ERROR_CODES.TOKEN_NOT_RECOGNIZED, 'Token not recognized');
    }
    // resolveBearerToken returns just the workspace/user link; re-fetch
    // the row for the scopes column.
    const tokenRow = await ctx.db.get(resolved.tokenId);
    if (!tokenRow || !tokenRow.scopes.includes('pr-review:run')) {
      throw err(ERROR_CODES.TOKEN_MISSING_SCOPE, 'Token lacks pr-review:run scope');
    }
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) {
      throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    }
    if (row.workspaceId !== resolved.workspaceId) {
      throw err(ERROR_CODES.RUN_NOT_IN_WORKSPACE, 'Run not found in this workspace');
    }
    const outcome = await cancelRunRow(ctx, row);
    const after = await getRunOfKind(ctx, runId, KIND);
    return { skipped: outcome === 'noop', status: after?.status ?? row.status };
  },
});

// Worker-facing mutations (`prreview:run` service token). Write mutations
// require `expectedAttemptId` fencing and throw `[stale_attempt]` on mismatch
// so a superseded worker (`processRun.ts`) exits cleanly without failing the row.

// Wraps `backend/lib/attemptId.ts` to emit the `[stale_attempt]` prefix.
function ensureAttemptId(
  row: { attemptId?: string },
  expectedAttemptId: string,
): void {
  ensureAttemptIdCore(row, expectedAttemptId, (message) => {
    throw err(ERROR_CODES.STALE_ATTEMPT, message);
  });
}

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('cloning_repo'),
          v.literal('surveying'),
          v.literal('rendering'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      surveyedJourneys: v.optional(
        v.array(
          v.object({
            slug: v.string(),
            name: v.string(),
            summary: v.string(),
            keyFiles: v.array(v.string()),
            estStateCount: v.number(),
          }),
        ),
      ),
      notRenderedJourneys: v.optional(v.array(v.object({ slug: v.string(), name: v.string() }))),
      previewLinks: v.optional(
        v.array(
          v.object({
            projectId: v.id('projects'),
            slug: v.string(),
            journeyName: v.string(),
          }),
        ),
      ),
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
  handler: async (ctx, { serviceToken, runId, expectedAttemptId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'prreview:run');
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    ensureAttemptId(row, expectedAttemptId);

    if (patch.status !== undefined) {
      const terminal = row.status === 'done' || row.status === 'failed';
      if (terminal) {
        throwAppError('CONFLICT', {
          resource: 'pr-review-run',
          hint: 'terminal-state',
          message: `Cannot transition out of terminal state ${row.status}.`,
        });
      }
      if (
        row.status === 'cancel_requested' &&
        patch.status !== 'failed' &&
        patch.status !== 'done'
      ) {
        throwAppError('CONFLICT', {
          resource: 'pr-review-run',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only failed/done are allowed (got ${patch.status}).`,
        });
      }
    }

    const merged: Partial<RunOf<typeof KIND>> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.surveyedJourneys !== undefined) merged.surveyedJourneys = patch.surveyedJourneys;
    if (patch.notRenderedJourneys !== undefined) merged.notRenderedJourneys = patch.notRenderedJourneys;
    if (patch.previewLinks !== undefined) merged.previewLinks = patch.previewLinks;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

export const appendTurn = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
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
    await requireRunToken(ctx, args.serviceToken, args.runId, 'prreview:run');
    const row = await getRunOfKind(ctx, args.runId, KIND);
    if (!row) throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    ensureAttemptId(row, args.expectedAttemptId);
    await appendRunTurn(ctx, args.runId, {
      turnIndex: args.turnIndex,
      role: args.role,
      content: args.content,
      kind: args.kind,
    });
  },
});

export const getRunStatus = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'prreview:run');
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS, attemptId: null, dsBuildStatus: null, dsRowOverrideId: null, lastError: null };
    return {
      status: row.status,
      // Returned alongside status so the worker detects supersession in one round trip.
      attemptId: row.attemptId ?? null,
      queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
      // DS-build child rollup + ephemeral override polled during `building_ds`.
      dsBuildStatus: row.dsBuildStatus ?? null,
      dsRowOverrideId: row.dsRowOverrideId ?? null,
      lastError: row.lastError ?? null,
    };
  },
});

// Returns the project if it is live, in the run's workspace, and uses the run's DS.
async function projectOnRunDesignSystem(
  ctx: QueryCtx,
  run: RunOf<typeof KIND>,
  projectId: Id<'projects'>,
): Promise<Doc<'projects'> | null> {
  const project = await getLiveProject(ctx, projectId);
  if (!project) return null;
  if (project.workspaceId !== run.workspaceId) return null;
  if (project.designSystemId !== String(run.designSystemId)) return null;
  return project;
}

// Workspace journeys on the run's design system plus its YAML, so the worker
// can flag journeys using changed components. Excludes prior PR-review and
// component-edit projects.
export const listDesignSystemJourneys = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    const dsYaml = ds ? (await readDesignSystemBody(ctx, ds)).yaml : '';
    const projects = await liveProjectsIn(ctx, run.workspaceId);
    return {
      dsYaml,
      journeys: projects
        .filter(
          (p) =>
            p.designSystemId === String(run.designSystemId) &&
            p.source !== 'pr-review' &&
            p.source !== 'component-import',
        )
        .map((p) => ({ projectId: p._id, name: p.name, slug: p.slug })),
    };
  },
});

// Chunked Yjs reads for one project from `listDesignSystemJourneys`. Same
// shape as the other run families' hydration reads.
export const listJourneyYjsIds = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    projectId: v.id('projects'),
  },
  handler: async (ctx, { serviceToken, runId, projectId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!(await projectOnRunDesignSystem(ctx, run, projectId))) return [];
    return readYjsIdsForProject(ctx, projectId);
  },
});

export const getJourneyYjsBytes = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    projectId: v.id('projects'),
    ids: v.array(v.id('yjsUpdates')),
  },
  handler: async (ctx, { serviceToken, runId, projectId, ids }) => {
    await peekRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!(await projectOnRunDesignSystem(ctx, run, projectId))) return [];
    return readYjsBytesForProject(ctx, projectId, ids);
  },
});

export const getTurnsForRun = makeRunGetTurns(KIND);

// Assemble a `RepoRef` from a PR-review run's flat `repo`/`provider`/`host` columns.
function prReviewRepoRef(args: {
  repoSpec: string | null;
  provider: 'github' | 'gitlab';
  host: string | null;
}): RepoRef | null {
  if (!args.repoSpec) return null;
  if (args.provider === 'gitlab') {
    return {
      kind: 'git',
      host: args.host ?? 'gitlab.com',
      repoPath: args.repoSpec,
      gitProvider: 'gitlab',
    };
  }
  return { kind: 'github', repo: args.repoSpec };
}

// Worker-scoped credential resolution using the token owner's `userId`.
export const getRepoCredentialForRun = action({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: {
      userId: Id<'users'>;
      repoSpec: string | null;
      provider: 'github' | 'gitlab';
      host: string | null;
    } = await ctx.runQuery(internal.prReviewRuns._resolveRunForRepoCredential, {
      serviceToken,
      runId,
    });
    // Read-only: PR-review only clones and GETs change metadata/diff.
    // Install-wide (`scopeToRepo: false`) is retained.
    return resolveRepoCredential(
      ctx,
      resolved.userId,
      prReviewRepoRef(resolved),
      {
        permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
        scopeToRepo: false,
      },
    );
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return {
      userId: run.userId,
      repoSpec: run.repo ?? null,
      provider: (run.provider ?? 'github') as 'github' | 'gitlab',
      host: run.host ?? null,
    };
  },
});

// Worker-scoped DS YAML fetch, mirrors `journeyImports.getDsForRun`. Returns
// the YAML + bundle URLs so the worker (and any future render check) has
// what the rendering child runs would themselves load.
export const getDsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const dsBody = await readDesignSystemBody(ctx, ds);
    return {
      yaml: dsBody.yaml,
      framework: ds.framework ?? 'react',
      bundleExports: ds.bundleExports ?? [],
      ...(await bundleUrlsForWorker(ctx.storage, ds)),
    };
  },
});

// Spawns a `journeyImport` child per affected journey under service-token trust.
// `targetedJourney.name` becomes the project name (pre-formatted by the worker).
export const spawnJourneyImportChild = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
    journeyName: v.string(),
    journeySummary: v.string(),
    // Survey-identified central files pre-read into the extract prompt (`chromePreread.ts`).
    journeyKeyFiles: v.optional(v.array(v.string())),
    // Repo-relative paths changed by the PR, used to flag touched frames (`state.prChange`).
    prChangedFiles: v.optional(v.array(v.string())),
    // Prior-push project to re-extract in place so PR preview URLs stay stable.
    preexistingProjectId: v.optional(v.id('projects')),
    // Optional ephemeral DS override minted for this PR (must be in the same workspace).
    designSystemIdOverride: v.optional(v.id('designSystems')),
  },
  handler: async (
    ctx,
    {
      serviceToken,
      runId,
      expectedAttemptId,
      journeyName,
      journeySummary,
      journeyKeyFiles,
      prChangedFiles,
      preexistingProjectId,
      designSystemIdOverride,
    },
  ) => {
    await requireRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    ensureAttemptId(run, expectedAttemptId);

    // Same-workspace guard on `preexistingProjectId`. If a prior preview was
    // deleted, fall back to minting a fresh project rather than failing the PR.
    let resolvedPreexistingId = preexistingProjectId;
    if (resolvedPreexistingId) {
      const proj = await getLiveProject(ctx, resolvedPreexistingId);
      if (!proj) {
        console.warn(
          `[prReview.spawnJourneyImportChild] preexistingProjectId ${resolvedPreexistingId} ` +
            `not found — falling back to fresh project for journey "${journeyName}"`,
        );
        resolvedPreexistingId = undefined;
      } else if (proj.workspaceId !== run.workspaceId) {
        throwAppError('FORBIDDEN_MEMBERSHIP', {
          resource: 'project',
          message: 'preexistingProjectId points to a project in a different workspace.',
        });
      }
    }

    // Same-workspace guard for the DS override.
    if (designSystemIdOverride) {
      const dsRow = await ctx.db.get(designSystemIdOverride);
      if (!dsRow) {
        throwAppError('NOT_FOUND', { resource: 'design-system', hint: 'override-missing' });
      }
      if (dsRow.workspaceId !== run.workspaceId) {
        throwAppError('FORBIDDEN_MEMBERSHIP', {
          resource: 'design-system',
          message: 'designSystemIdOverride points to a row in a different workspace.',
        });
      }
    }

    const now = Date.now();

    // Re-point the reused project to `childDesignSystemId` so reaping the prior
    // push's superseded ephemeral DS does not leave a dangling reference.
    const childDesignSystemId = designSystemIdOverride ?? run.designSystemId;
    if (resolvedPreexistingId) {
      await ctx.db.patch(resolvedPreexistingId, {
        designSystemId: childDesignSystemId,
        updatedAt: now,
      });
    }

    const childRunId = await insertRun<'journeyImport'>(ctx, {
      kind: 'journeyImport',
      workspaceId: run.workspaceId,
      userId: run.userId,
      status: 'queued',
      // Pin to `headSha` (or the local checkout folder); child clones independently.
      ...prReviewChildSource(run),
      designSystemId: childDesignSystemId,
      framework: run.framework,
      journeys: [],
      targetedJourney: {
        name: journeyName,
        summary: journeySummary,
        keyFiles: journeyKeyFiles,
      },
      prChangedFiles,
      preexistingProjectId: resolvedPreexistingId,
      // `mintProjectForRun` uses this to stamp `source: 'pr-review'` + PR coordinates.
      prReviewParentId: runId,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    // A parent waiting on children does not count against MAX_PARALLEL_RUNS.
    return { childRunId };
  },
});

// Spawns a DS-build child (`dsImport` row inserted at `status: 'publishing'`,
// skipping the agent loop) when the PR diff touches DS source files.
// `generatedManifest` is a placeholder so `prepareImportDesignSystemRow` can
// insert the ephemeral DS row; the worker reads the PR's actual `statecraft.yaml`
// and `completePublishRun` patches this parent's `dsRowOverrideId`.
export const spawnDsBuildChild = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
  },
  handler: async (ctx, { serviceToken, runId, expectedAttemptId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'prreview:run');
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    ensureAttemptId(run, expectedAttemptId);

    const canonical = await ctx.db.get(run.designSystemId);
    if (!canonical) {
      throwAppError('NOT_FOUND', { resource: 'design-system', hint: 'canonical-missing' });
    }
    const canonicalBodyForImport = await readDesignSystemBody(ctx, canonical!);

    const now = Date.now();
    const childRunId = await insertRun<'dsImport'>(ctx, {
      kind: 'dsImport',
      workspaceId: run.workspaceId,
      userId: run.userId,
      // Skip the agent loop and go straight to publish.
      status: 'publishing',
      ...prReviewChildSource(run),
      frameworkHint: canonical.framework ?? 'react',
      // Placeholder for `prepareImportDesignSystemRow`; overwritten after publish
      // from the PR checkout's actual `statecraft.yaml`.
      generatedManifest: {
        statecraftYaml:
          canonicalBodyForImport.generatedStatecraftYaml ??
          '# PR-review placeholder — worker reads manifest from repo\n',
        dsYaml: canonicalBodyForImport.yaml,
      },
      queuedUserPrompts: [],
      prReviewParentId: runId,
      ...(run.localCheckout?.manifestPath ? { prReviewManifestPath: run.localCheckout.manifestPath } : {}),
      attemptId: run.attemptId,
      createdAt: now,
      updatedAt: now,
    });

    await patchRun(ctx, runId, KIND, {
      status: 'building_ds',
      currentPhase: 'spawning_ds_build',
      dsBuildChildId: childRunId,
      dsBuildStatus: 'building',
      updatedAt: now,
    });

    return { childRunId };
  },
});

// Cascades cancellation to all non-terminal children via `by_pr_review_parent`:
// journey-import children are cancelled via `cancelRunRow`, while a DS-build
// child (which has no turn loop) is failed directly. Intentionally not
// attempt-fenced so stale workers can still clean up superseded children.
export const cancelChildren = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'prreview:run');
    const children = await ctx.db
      .query('runs')
      .withIndex('by_pr_review_parent', (q) => q.eq('prReviewParentId', runId))
      .collect();
    const now = Date.now();
    let cancelled = 0;
    let dsBuildCancelled = false;
    for (const child of children) {
      if (child.kind === 'journeyImport') {
        if ((await cancelRunRow(ctx, child)) !== 'noop') cancelled++;
        continue;
      }
      if (child.kind !== 'dsImport') continue;
      // DS-build child runs the publish shell (no turn loop), so fail it directly.
      if (
        child.status === 'done' ||
        child.status === 'failed' ||
        child.status === 'idle' ||
        child.status === 'cancel_requested'
      ) {
        continue;
      }
      await patchRun(ctx, child._id, 'dsImport', {
        status: 'failed',
        currentPhase: 'cancelled_by_parent',
        lastError: 'PR-review parent run was cancelled',
        publishingClaimedAtMs: undefined,
        updatedAt: now,
      });
      dsBuildCancelled = true;
    }

    return {
      cancelled,
      total: children.length,
      dsBuildCancelled,
    };
  },
});

// Re-points any preview projects back to the canonical DS and deletes this
// run's ephemeral DS row + bundle blobs. Called in the worker's `finally` and
// by cron; intentionally not attempt-fenced and idempotent.
export const cleanupEphemeralDs = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'prreview:run');
    const parent = await getRunOfKind(ctx, runId, KIND);
    if (!parent) {
      throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    }
    if (!parent.dsRowOverrideId) {
      return { cleaned: false as const, reason: 'no_override' as const };
    }
    // Runner-built published previews persist past run end (reaped on
    // supersession or TTL in `_cleanupEphemeralDsSweep`); worker-built and
    // unpublished rows are deleted here.
    const dsRow = await ctx.db.get(parent.dsRowOverrideId);
    if (dsRow && keepPreviewAtRunEnd(dsRow, parent)) {
      return { cleaned: false as const, reason: 'runner_build_persists' as const };
    }
    if (!dsRow) {
      await patchRun(ctx, runId, KIND, {
        dsRowOverrideId: undefined,
        updatedAt: Date.now(),
      });
      return { cleaned: false as const, reason: 'already_gone' as const };
    }

    if (dsRow.prReviewRunId !== runId) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'pr-review-run-id-mismatch',
        message: `Refusing to clean DS row ${parent.dsRowOverrideId}: prReviewRunId ${dsRow.prReviewRunId ?? '<unset>'} does not match run ${runId}.`,
      });
    }

    // Re-point workspace projects referencing the ephemeral DS back to canonical.
    // includes-trash: a restored project needs its design system.
    const wsProjects = await ctx.db
      .query('projects')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', parent.workspaceId))
      .collect();
    const stillReferencing = wsProjects.filter(
      (p) => p.designSystemId === parent.dsRowOverrideId,
    );
    const now = Date.now();
    for (const proj of stillReferencing) {
      await ctx.db.patch(proj._id, {
        designSystemId: parent.designSystemId,
        updatedAt: now,
      });
    }

    // Delete bundle blobs before the row (best-effort; may already be GC'd).
    if (dsRow.bundleStorageId) {
      try {
        await ctx.storage.delete(dsRow.bundleStorageId);
      } catch {
        // best-effort
      }
    }
    if (dsRow.bundleCssStorageId) {
      try {
        await ctx.storage.delete(dsRow.bundleCssStorageId);
      } catch {
        // best-effort
      }
    }

    await deleteDesignSystemBody(ctx, parent.dsRowOverrideId);
    await ctx.db.delete(parent.dsRowOverrideId);
    await patchRun(ctx, runId, KIND, {
      dsRowOverrideId: undefined,
      updatedAt: now,
    });

    return {
      cleaned: true as const,
      reassignedProjects: stillReferencing.length,
    };
  },
});

// 5-min cron safety net (`backend/crons.ts`) for ephemeral PR-review DS rows.
// Retention is governed by `keepEndedPreview` (`lib/prReviewEphemeral.ts`).
// Bounded per batch and self-reschedules while full to drain backlogs without
// unbounded `.collect()` reads.
const SWEEP_BATCH = 200;

export const _cleanupEphemeralDsSweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    // Query only ephemeral rows via `by_is_ephemeral` (stamped `true` at insert).
    const ephemeralDsRows = await ctx.db
      .query('designSystems')
      .withIndex('by_is_ephemeral', (q) => q.eq('isEphemeral', true))
      .take(SWEEP_BATCH);
    let deleted = 0;
    let reassigned = 0;

    // Exclude component-editing preview rows: their lifetime is tied to pending
    // component edits (`lib/pendingEdits.ts`), not PR-review runs.
    const sweepable = ephemeralDsRows.filter((r) => r.previewOfDesignSystemId === undefined);

    // Claimed ephemerals: linked to a prReviewRuns parent (`prReviewRunId` set).
    const ephemeralRows = sweepable.filter(
      (r) => r.prReviewRunId !== undefined,
    );
    // Pending-but-unclaimed ephemerals: rows minted by
    // `_mintEphemeralPublishTokenFromHttp` whose POST `/run` follow-up never
    // arrived (`pendingPrReview` set, `prReviewRunId` unset; no projects can
    // reference these yet).
    const pendingRows = sweepable.filter(
      (r) => r.prReviewRunId === undefined && r.pendingPrReview !== undefined,
    );
    for (const dsRow of pendingRows) {
      if (!dsRow.pendingPrReview) continue;
      if (dsRow.pendingPrReview.expiresAt > now) continue;
      if (dsRow.bundleStorageId) {
        try {
          await ctx.storage.delete(dsRow.bundleStorageId);
        } catch {
          // best-effort
        }
      }
      if (dsRow.bundleCssStorageId) {
        try {
          await ctx.storage.delete(dsRow.bundleCssStorageId);
        } catch {
          // best-effort
        }
      }
      await deleteDesignSystemBody(ctx, dsRow._id);
      await ctx.db.delete(dsRow._id);
      deleted++;
    }

    for (const dsRow of ephemeralRows) {
      if (dsRow.prReviewRunId === undefined) continue;
      const parent = await getRunOfKind(ctx, dsRow.prReviewRunId, KIND);
      // No parent → orphan; delete. Parent running → keep unless superseded by a
      // newer `dsRowOverrideId`. Parent terminal → keep until `keepEndedPreview`
      // expires (grace window for v1/unpublished rows, bounded TTL for v2 runner
      // previews since CI sends no PR-closed webhook).
      if (parent) {
        const superseded =
          parent.dsRowOverrideId !== undefined &&
          parent.dsRowOverrideId !== dsRow._id;
        const terminal = parent.status === 'done' || parent.status === 'failed';
        if (!superseded) {
          if (!terminal) continue;
          if (keepEndedPreview(dsRow, parent, now)) continue;
        }
      }
      // includes-trash: a restored project needs its design system.
      const wsProjects = await ctx.db
        .query('projects')
        .withIndex('by_workspace', (q) =>
          q.eq('workspaceId', dsRow.workspaceId),
        )
        .collect();
      const stillReferencing = wsProjects.filter(
        (p) => p.designSystemId === dsRow._id,
      );
      for (const proj of stillReferencing) {
        const fallback = parent?.designSystemId;
        if (!fallback) continue;
        await ctx.db.patch(proj._id, {
          designSystemId: fallback,
          updatedAt: now,
        });
        reassigned++;
      }
      if (dsRow.bundleStorageId) {
        try {
          await ctx.storage.delete(dsRow.bundleStorageId);
        } catch {
          // best-effort
        }
      }
      if (dsRow.bundleCssStorageId) {
        try {
          await ctx.storage.delete(dsRow.bundleCssStorageId);
        } catch {
          // best-effort
        }
      }
      await deleteDesignSystemBody(ctx, dsRow._id);
      await ctx.db.delete(dsRow._id);
      if (parent && parent.dsRowOverrideId === dsRow._id) {
        await patchRun(ctx, parent._id, KIND, {
          dsRowOverrideId: undefined,
          updatedAt: now,
        });
      }
      deleted++;
    }
    // A full batch means there may be more behind it, so keep going rather
    // than waiting 30 minutes per 200 rows to drain a backlog.
    if (ephemeralDsRows.length === SWEEP_BATCH) {
      await ctx.scheduler.runAfter(0, internal.prReviewRuns._cleanupEphemeralDsSweep, {});
    }
    return { deleted, reassigned };
  },
});

// One-shot idempotent backfill: stamp `isEphemeral: true` on any pre-existing
// ephemeral `designSystems` row missing the `isEphemeral` discriminator so
// `_cleanupEphemeralDsSweep` (which queries `by_is_ephemeral`) can reap it.
export const _backfillIsEphemeral = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query('designSystems').collect();
    let stamped = 0;
    for (const row of rows) {
      const ephemeral =
        row.prReviewRunId !== undefined || row.pendingPrReview !== undefined;
      if (ephemeral && row.isEphemeral !== true) {
        await ctx.db.patch(row._id, { isEphemeral: true });
        stamped++;
      }
    }
    return { scanned: rows.length, stamped };
  },
});

// Worker reads back the projectIds of every child it spawned so it can build
// the final `previewLinks` array. Service-token gated; bypasses the user-auth
// membership gate of the public `journeyImports.getById`.
export const getChildJourneyImportProjects = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    childRunIds: v.array(v.id('runs')),
  },
  handler: async (ctx, { serviceToken, runId, childRunIds }) => {
    await peekRunToken(ctx, serviceToken, runId, 'prreview:run');
    const results: Array<{
      runId: Id<'runs'>;
      status: string;
      projectId: Id<'projects'> | null;
      projectSlug: string | null;
      projectName: string | null;
      lastError: string | null;
    }> = [];
    for (const childRunId of childRunIds) {
      const row = await getRunOfKind(ctx, childRunId, 'journeyImport');
      // A run that another review started counts as missing.
      if (!row || row.prReviewParentId !== runId) {
        results.push({
          runId: childRunId,
          status: 'missing',
          projectId: null,
          projectSlug: null,
          projectName: null,
          lastError: 'child run not found',
        });
        continue;
      }
      let projectSlug: string | null = null;
      let projectName: string | null = null;
      if (row.projectId) {
        const proj = await getLiveProject(ctx, row.projectId);
        if (proj) {
          projectSlug = proj.slug;
          projectName = proj.name;
        }
      }
      results.push({
        runId: childRunId,
        status: row.status,
        projectId: row.projectId ?? null,
        projectSlug,
        projectName,
        lastError: row.lastError ?? null,
      });
    }
    return results;
  },
});

// -----------------------------------------------------------------------------
// Internal test helpers for smoke tests without a real GitHub Action.
// -----------------------------------------------------------------------------

export const _devGetStatus = internalMutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    // Pulls the DS-build child + ephemeral DS row inline so a single
    // `_devGetStatus` call shows the full ephemeral-DS state machine
    // without three follow-up `backend data` queries.
    const dsBuildChild = row.dsBuildChildId
      ? await getRunOfKind(ctx, row.dsBuildChildId, 'dsImport')
      : null;
    const ephemeralDs = row.dsRowOverrideId
      ? await ctx.db.get(row.dsRowOverrideId)
      : null;
    return {
      status: row.status,
      currentPhase: row.currentPhase ?? null,
      surveyedJourneys: row.surveyedJourneys.length,
      previewLinks: row.previewLinks,
      lastError: row.lastError ?? null,
      attemptId: row.attemptId ?? null,
      updatedAt: row.updatedAt,
      designSystemId: row.designSystemId,
      dsBuildChildId: row.dsBuildChildId ?? null,
      dsBuildStatus: row.dsBuildStatus ?? null,
      dsRowOverrideId: row.dsRowOverrideId ?? null,
      dsBuildChild: dsBuildChild
        ? {
            _id: dsBuildChild._id,
            status: dsBuildChild.status,
            currentPhase: dsBuildChild.currentPhase ?? null,
            lastError: dsBuildChild.lastError ?? null,
          }
        : null,
      ephemeralDs: ephemeralDs
        ? {
            _id: ephemeralDs._id,
            slug: ephemeralDs.slug,
            name: ephemeralDs.name,
            prReviewRunId: ephemeralDs.prReviewRunId ?? null,
            hasBundle: ephemeralDs.bundleStorageId !== undefined,
          }
        : null,
    };
  },
});

// Seed a stubbed `prReview` row (default `status: 'surveying'`) for smoke-testing
// the ephemeral-DS flow without a real PR. Requires an existing workspace API token.
export const _devSeedRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    status: v.optional(
      v.union(
        v.literal('queued'),
        v.literal('cloning_repo'),
        v.literal('surveying'),
        v.literal('building_ds'),
        v.literal('rendering'),
      ),
    ),
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  },
  handler: async (ctx, args) => {
    const ws = await ctx.db.get(args.workspaceId);
    if (!ws) throwAppError('NOT_FOUND', { resource: 'workspace' });
    const ds = await ctx.db.get(args.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds.workspaceId !== args.workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
    }
    const token = await ctx.db
      .query('workspaceApiTokens')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', args.workspaceId))
      .first();
    if (!token) {
      throwAppError('PRECONDITION', {
        resource: 'token',
        hint: 'no-workspace-token',
        message: 'Create a workspace API token before seeding.',
      });
    }
    const now = Date.now();
    const attemptId = `att_${now}_devseed`;
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: ws.createdBy,
      createdByTokenId: token._id,
      repo: 'statecraftapp/smoke-test',
      prNumber: 0,
      baseSha: '0000000000000000000000000000000000000000',
      headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      designSystemId: args.designSystemId,
      framework: args.framework ?? ds.framework ?? 'react',
      status: args.status ?? 'surveying',
      surveyedJourneys: [],
      previousJourneys: [],
      previewLinks: [],
      queuedUserPrompts: [],
      attemptId,
      createdAt: now,
      updatedAt: now,
    });
    return { runId, attemptId, tokenId: token._id };
  },
});

// Smoke-test helper: inserts an ephemeral DS row and mirrors `completePublishRun`
// so the parent transitions to `rendering` without needing a running worker or
// service token.
export const _devSimulateDsBuildSuccess = internalMutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const parent = await requireRunOfKind(ctx, runId, KIND);
    if (!parent.dsBuildChildId) {
      throwAppError('PRECONDITION', { resource: 'pr-review-run', hint: 'no-ds-build-child' });
    }
    const child = await getRunOfKind(ctx, parent.dsBuildChildId, 'dsImport');
    if (!child) throwAppError('NOT_FOUND', { resource: 'ds-build-child' });
    if (child.status === 'done') {
      throwAppError('CONFLICT', { resource: 'ds-build-child', hint: 'already-done' });
    }
    // Tolerates `failed` in case a standing worker raced the seed and failed on the fake repo.
    const canonical = await ctx.db.get(parent.designSystemId);
    if (!canonical) throwAppError('NOT_FOUND', { resource: 'design-system', hint: 'canonical-missing' });

    const slug = `${canonical.slug}-devsmoke-${parent.dsBuildChildId.slice(-6)}`;
    const now = Date.now();
    const canonicalBody = await readDesignSystemBody(ctx, canonical);
    const ephemeralDsId = await ctx.db.insert('designSystems', {
      workspaceId: parent.workspaceId,
      name: `${canonical.name} (PR preview / dev-smoke)`,
      slug,
      framework: canonical.framework ?? 'react',
      createdBy: parent.userId,
      updatedAt: now,
      manifestSource: 'ci',
      prReviewRunId: runId,
      isEphemeral: true,
    });
    await writeDesignSystemBody(ctx, ephemeralDsId, {
      yaml: canonicalBody.yaml,
      generatedStatecraftYaml: canonicalBody.generatedStatecraftYaml,
    });

    await patchRun(ctx, parent.dsBuildChildId, 'dsImport', {
      finalDesignSystemId: ephemeralDsId,
      status: 'done',
      currentPhase: 'published',
      publishingClaimedAtMs: undefined,
      updatedAt: now,
    });
    await patchRun(ctx, runId, KIND, {
      dsBuildStatus: 'done',
      dsRowOverrideId: ephemeralDsId,
      status: 'rendering',
      currentPhase: 'ds_build_complete',
      updatedAt: now,
    });

    return {
      ephemeralDsId,
      ephemeralSlug: slug,
      parentStatus: 'rendering' as const,
    };
  },
});

// Internal test helper: force a run into `cancel_requested` without user auth.
export const _devCancel = internalMutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    const outcome = await cancelRunRow(ctx, row);
    const after = await getRunOfKind(ctx, runId, KIND);
    return { skipped: outcome === 'noop', status: after?.status ?? row.status };
  },
});

// Dev helper: list every journey-import child spawned by this PR-review
// run, via the `by_pr_review_parent` index. Useful for smoke-testing the
// cascade (cancel propagation, render progress) without authentication.
export const _devListChildren = internalMutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const rows = await ctx.db
      .query('runs')
      .withIndex('by_pr_review_parent', (q) => q.eq('prReviewParentId', runId))
      .collect();
    const children = rows.filter((c) => c.kind === 'journeyImport');
    return children.map((c) => ({
      _id: c._id,
      status: c.status,
      currentPhase: c.currentPhase ?? null,
      projectId: c.projectId ?? null,
      targetedJourney: c.targetedJourney ?? null,
      lastError: c.lastError ?? null,
      updatedAt: c.updatedAt,
    }));
  },
});
