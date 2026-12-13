// PR-review runs: one row per (workspaceId, repo, prNumber). Created by a
// GitHub Action POSTing to `/api/pr-reviews/run` (see `convex/http.ts`) with
// a workspace API token bearing the `pr-review:run` scope. A server-side
// worker (services/journey-worker) claims the row, clones the repo at HEAD,
// runs a dedicated survey agent that proposes user journeys touched by the
// PR's diff, then spawns one journey-import child run per affected journey.
// The existing journey-import worker picks those up and renders them as
// the "after" state of the PR.
//
// Re-runs (subsequent push to the same PR) upsert on (workspaceId, repo,
// prNumber): the row's headSha is bumped, status is reset to `queued`, and
// `previousJourneys` carries the slug → projectId map from the prior run
// so the survey agent can reuse slugs where the journey still applies.
//
// v1 keeps re-runs simple: each push mints fresh projects via spawned
// journey-import children. `previousJourneys` is recorded for v2 but is not
// yet wired to reuse projects in place. That is a follow-up.
//
// Status machine:
//   queued → cloning_repo → surveying → rendering → done
//                                                ↘ failed
// cancel_requested is permitted from any non-terminal state.

import { v } from 'convex/values';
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
import {
  requireServiceToken,
  normalizeBearer,
  peekServiceToken,
} from './serviceTokens';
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
  listRunTurns,
  listWorkspaceRuns,
  newAttemptId,
  patchRun,
  requireRunOfKind,
  type RunOf,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import { bundleUrlsForWorker } from './lib/bundlePeers';
import { checkoutRelativePath, prReviewChildSource } from './lib/prReviewChildSource';
import { readYjsBytesForProject, readYjsIdsForProject } from './lib/yjsRunReads';

// This module is the facade for `runs` rows with `kind: 'prReview'`. Function
// names are unchanged; every run id is checked to be this kind. Its children
// are `journeyImport` and `dsImport` rows.
const KIND = 'prReview' as const;
const runIdArg = v.id('runs');

// -----------------------------------------------------------------------------
// Error codes used by both the throws in this file and the HTTP status mapping
// in `convex/http.ts`. Each throw embeds its code as a `[code]` prefix on the
// Error message; the HTTP handler parses that prefix and maps it to a status.
//
// The HTTP map switches on codes rather than on message wording, so rewording
// a code here is a breaking change for the HTTP route while the `messages` are
// user-facing and safe to edit.
//
// `STALE_ATTEMPT` is the exception: it is caught by the worker itself rather
// than the HTTP handler, signalling that the row was re-claimed by a newer push
// and the stale worker should bow out cleanly. See processRun.ts.
// -----------------------------------------------------------------------------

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

// Convex wraps thrown errors as `"Uncaught Error: <message>\n    at …"` plus
// a multi-line stack trace before they reach the HTTP-layer catch block.
// Match the `[code]` prefix anywhere in the input (not anchored), capturing
// up to the first newline so the stack trace gets stripped from the user-
// facing message. Caught by the demo-repo smoke test on PR #42.
const ERROR_PREFIX_RE = /\[([a-z_]+)\]\s*([^\n]*)/;

function err(code: ErrorCode, message: string): Error {
  return new Error(`[${code}] ${message}`);
}

// Parser for the HTTP layer, exported so `convex/http.ts` can extract the
// code without duplicating the regex.
export function parseErrorCode(message: string): {
  code: ErrorCode | null;
  cleanMessage: string;
} {
  const m = ERROR_PREFIX_RE.exec(message);
  if (!m) return { code: null, cleanMessage: message };
  return { code: m[1] as ErrorCode, cleanMessage: m[2].trim() };
}

const MAX_SCOPE_LEN = 4000;

// -----------------------------------------------------------------------------
// HTTP-entry internal mutations, called only from `convex/http.ts`'s
// `/api/pr-reviews/run` route. Internal (not public) so workspace members
// can't bypass the HTTP-level rate limits or bearer-token plumbing by
// calling them directly from a browser.
//
// `_resolveTokenForHttp` validates the bearer + patches lastUsedAt; the
// handler stops if it returns null. `_createFromHttp` then runs the
// upsert. Splitting the two means the handler can return distinct error
// statuses (401 for bad token, 400/403/500 for create failures).
// -----------------------------------------------------------------------------

export const _resolveTokenForHttp = internalMutation({
  args: { bearerToken: v.string() },
  handler: async (ctx, { bearerToken }) => {
    const resolved = await resolveBearerToken(ctx, normalizeBearer(bearerToken));
    if (!resolved) return null;
    return { tokenId: resolved.tokenId };
  },
});

/**
 * Validate a PR-review repo argument and confirm the token's owner can actually
 * reach it. One function, because `_createFromHttp` and
 * `_mintEphemeralPublishTokenFromHttp` carried the same twenty lines each, and
 * issue #207 would have grown both to thirty.
 *
 * Returns the normalized repo path, so a caller can't store a differently
 * trimmed copy of what was just checked.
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
    // PR-review v2 fields. When `buildMode === 'runner'`, the GitHub Action
    // runner already built the ephemeral DS via `mintEphemeralPublishToken` +
    // `statecraft publish` before calling this endpoint, and passes the
    // resulting DS row id back in `ephemeralDesignSystemId`. We pre-populate
    // `dsBuildStatus: 'done'` + `dsRowOverrideId` so the worker skips its
    // own build branch (see `services/journey-worker/src/prReview/processRun.ts`).
    // Absent / 'worker' = v1 path: worker decides via `dsDiffCheck` after
    // claiming the run, spawns `spawnDsBuildChild` if needed.
    buildMode: v.optional(v.union(v.literal('worker'), v.literal('runner'))),
    ephemeralDesignSystemId: v.optional(v.id('designSystems')),
    ephemeralDesignSystemSlug: v.optional(v.string()),
    // Issue #207 Phase 3. Absent ⇒ github.com, so the existing Action's body
    // continues to work byte-for-byte.
    provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
    host: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const token = await ctx.db.get(args.tokenId);
    if (!token) throw err(ERROR_CODES.TOKEN_NOT_FOUND, 'Token not found');
    if (!token.scopes.includes('pr-review:run')) {
      throw err(ERROR_CODES.TOKEN_MISSING_SCOPE, 'Token lacks pr-review:run scope');
    }
    // Light validation. The HTTP handler already trimmed obviously bad
    // input, but we re-check here so a future direct caller (mutation
    // shell, internal cron) gets the same guards.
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

    // Resolve DS by explicit slug. The slug is either pulled from the
    // repo's `statecraft.yaml` (top-level `slug:` field, read by the
    // GitHub Action's run.sh) or supplied via the action's `design-system:`
    // input. The slug is required every time rather than auto-picking the
    // workspace's single DS, which made the repo-to-DS link implicit and
    // broke when a workspace added a second DS.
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

    // v2: validate the ephemeral DS the action pre-built on the runner. The
    // action minted this row via `mintEphemeralPublishToken` (which set
    // `pendingPrReview` matching this repo/prNumber/headSha) and then
    // overwrote its contents via `statecraft publish`. We verify the row
    // belongs to the token's workspace + claims still match the request +
    // hasn't been claimed yet by a different run. Failures here are
    // unrecoverable (the action would need to re-mint).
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

    // Upsert lookup. The same (workspace, provider, repo, pr) tuple is hit on
    // every push to the change.
    //
    // `provider` is in the key because `repo` alone isn't a namespace: a GitHub
    // PR #42 and a GitLab MR !42 on identically-named projects would otherwise
    // land on one row. It is keyed through `prReviewProviderKey`, which
    // collapses github to `undefined`, so this matches rows written before #207
    // added the column, and keeps matching them even if a caller starts sending
    // `provider: 'github'` explicitly. See `lib/prReviewKey.ts`.
    // Only `prReview` rows carry `repo` + `prNumber`, so the index matches no
    // other kind.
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

// -----------------------------------------------------------------------------
// PR-review v2: runner-side build flow.
//
// The action runner calls `POST /api/pr-reviews/mint-ephemeral-publish-token`
// first (when `dsDiffCheck` flagged DS source changes in the PR), receives a
// fresh `bundle:publish`-scoped token bound to a freshly-minted ephemeral DS
// row, then runs `pnpm install && statecraft publish` to populate the row.
// On success it posts `/api/pr-reviews/run` with `buildMode='runner'` +
// `ephemeralDesignSystemId`, which `_createFromHttp` (above) validates and
// claims via the pending → linked transition.
//
// The token is `boundDesignSystemId`-scoped to exactly one row, enforced in
// `publishLiveManifestViaToken` (convex/designSystems.ts). A leaked
// ephemeral token cannot republish any other DS, including the canonical
// one. 45-min TTL mirrors `mintPublishTokenForRun`.
// -----------------------------------------------------------------------------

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
// shape as `convex/designSystemImports.ts::findAvailableDsSlug`; duplicated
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
      // `convex/designSystems.ts::yamlIsLiveSource`). `statecraft publish`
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
    return listRunTurns(ctx, runId);
  },
});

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

// -----------------------------------------------------------------------------
// Worker-facing mutations (service-token authenticated, scope `prreview:run`).
//
// Attempt fencing: every write-side worker mutation requires the caller to
// pass the `expectedAttemptId` it claimed. We compare against the row's
// current `attemptId` and throw `[stale_attempt]` if they differ. This blocks
// a worker whose run has been superseded by a newer push (which `_createFromHttp`
// re-queues with a fresh `attemptId`) from clobbering the new attempt's state.
//
// `[stale_attempt]` is caught by the worker rather than the HTTP layer. See
// `services/journey-worker/src/prReview/processRun.ts`. The worker exits
// cleanly without trying to mark the row failed, since the new attempt owns
// the row now.
// -----------------------------------------------------------------------------

// Local wrapper over the shared fencing core (`convex/lib/attemptId.ts`) that
// preserves this module's HTTP-parsed throw path: `err(ERROR_CODES.STALE_ATTEMPT,
// …)` prepends the `[stale_attempt]` prefix the worker matches on. Call sites
// stay `ensureAttemptId(row, expectedAttemptId)`.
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
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'prreview:run');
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
    await requireServiceToken(ctx, normalizeBearer(args.serviceToken), 'prreview:run');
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
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('prreview:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:prreview:run' });
    }
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return { ...VANISHED_RUN_STATUS, attemptId: null, dsBuildStatus: null, dsRowOverrideId: null, lastError: null };
    return {
      status: row.status,
      // Returned alongside status so the worker's turn-boundary check can
      // compare against the attemptId it captured at claim time in one round
      // trip. If `attemptId` differs from the worker's captured value, the
      // run has been superseded and the worker should exit cleanly (treated
      // identically to `status === 'cancel_requested'`).
      attemptId: row.attemptId ?? null,
      queuedCount: row.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
      // DS-build child rollup + override. The parent worker polls this query
      // while in `building_ds` to detect when the child terminated and to
      // pick up the ephemeral DS row id for the render-spawn phase.
      // `lastError` carries the DS-build's error text on failure (patched by
      // `failPublishRun` when the child is PR-review-spawned). All four are
      // null when this run never spawned a DS-build child.
      dsBuildStatus: row.dsBuildStatus ?? null,
      dsRowOverrideId: row.dsRowOverrideId ?? null,
      lastError: row.lastError ?? null,
    };
  },
});

// Worker-scoped transcript fetch. The user-facing `listTurns` query above
// requires membership; the worker has elevated service-token trust and
// needs this on re-runs to seed `turnIndex` past prior attempts so new
// turns don't collide at indices 0,1,2…
async function requirePrReviewReader(ctx: QueryCtx, serviceToken: string) {
  const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (!resolved.scopes.includes('prreview:run')) {
    throwAppError('TOKEN_INVALID', { hint: 'missing-scope:prreview:run' });
  }
}

/**
 * The project, when it is in the run's workspace and uses the run's design
 * system. The component-use check reads only these projects.
 */
async function projectOnRunDesignSystem(
  ctx: QueryCtx,
  run: RunOf<typeof KIND>,
  projectId: Id<'projects'>,
): Promise<Doc<'projects'> | null> {
  const project = await ctx.db.get(projectId);
  if (!project) return null;
  if (project.workspaceId !== run.workspaceId) return null;
  if (project.designSystemId !== String(run.designSystemId)) return null;
  return project;
}

// The workspace's journeys on the run's design system, and that design
// system's YAML. The worker reads the component names from the YAML and marks
// every journey that uses a changed component as affected, whatever the
// survey agent proposed. Projects that earlier PR reviews made, and component
// edit projects, are left out.
export const listDesignSystemJourneys = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requirePrReviewReader(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    const dsYaml = ds ? (await readDesignSystemBody(ctx, ds)).yaml : '';
    const projects = await ctx.db
      .query('projects')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', run.workspaceId))
      .collect();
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
    await requirePrReviewReader(ctx, serviceToken);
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
    await requirePrReviewReader(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!(await projectOnRunDesignSystem(ctx, run, projectId))) return [];
    return readYjsBytesForProject(ctx, projectId, ids);
  },
});

export const getTurnsForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('prreview:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:prreview:run' });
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

// Worker-scoped credential resolution, mirroring
// `journeyImports.getRepoCredentialForRun`. Uses the run's `userId`
// (the workspace member whose `workspaceApiToken` minted the run) to resolve
// their credential for the repo.
//
/**
 * The `RepoRef` for a PR-review run, assembled from its flat columns.
 *
 * Shared by the credential resolver and both child-spawn sites. The children
 * clone independently (different process lifetimes, so they can't share the
 * parent's clone), which means each of them needs the same source coordinates
 * and getting one of the three out of step would produce a child that reviews
 * the wrong host's code.
 */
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

// `prReviewRuns` stores flat `repo`/`provider`/`host` rather than a
// `repoSource` object, since it predates that shape and the columns are in
// an index, so the ref is assembled here instead of read off the row.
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
    // Read-only (issue #210 Finding 4): PR-review only clones + GETs change
    // metadata/diff. Install-wide (`scopeToRepo: false`) is retained.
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
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('prreview:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:prreview:run' });
    }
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
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('prreview:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:prreview:run' });
    }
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

// Worker spawns one journey-import child per surveyed-and-affected journey.
// The existing journey-worker picks up these rows via its normal claim loop
// and renders them. We don't reach into `journeyImports.create` because that
// requires a user-auth context; instead we insert directly here under the
// elevated service-token trust, copying the same field shape.
//
// `targetedJourney.name` is the final project name, and the journey-worker
// passes it straight into `mintProjectForRun`. The PR-review worker is
// expected to pre-format it as `PR #<n>: <journey>` so the resulting
// project is identifiable in the workspace list.
export const spawnJourneyImportChild = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
    journeyName: v.string(),
    journeySummary: v.string(),
    // Optional: files the survey identified as central to this journey
    // (route components, layout/chrome files). Worker pre-reads these
    // into the extract agent's initial user message so it doesn't have
    // to re-discover them. See chromePreread.ts in the journey-worker.
    journeyKeyFiles: v.optional(v.array(v.string())),
    // The repo-relative paths this pull request changed. Threaded onto the
    // child run so the extract agent + worker can flag the frames the PR
    // touched (see the journey-import arm's `prChangedFiles`).
    prChangedFiles: v.optional(v.array(v.string())),
    // Optional project to render into. Set when this slug was already rendered
    // on a previous push to the same PR: the journey-import worker hydrates
    // the project's Y.Doc, clears existing states + transitions in one
    // transaction, then re-extracts. Keeps PR-comment URLs stable across
    // pushes. Caller (PR-review worker) derives this from `run.previousJourneys`.
    preexistingProjectId: v.optional(v.id('projects')),
    // Optional DS row to render against instead of the parent run's
    // canonical `designSystemId`. Set by the worker when a prior DS-build
    // child minted an ephemeral PR-scoped DS row (`run.dsRowOverrideId`).
    // The override row must live in the same workspace as the parent run.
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
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'prreview:run');
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    ensureAttemptId(run, expectedAttemptId);

    // Guard: if a preexisting project was passed, it must belong to the
    // same workspace, otherwise an attacker controlling one workspace's
    // service token could overwrite a project in another workspace. The
    // missing-project case is not fatal: previewLinks references previous-
    // push project ids, but a user might have deleted those projects
    // between PR-review runs (or some upstream cleanup did). Failing the
    // entire PR-review for a stale slug-to-projectId entry would mean a
    // single user delete permanently breaks every future review of that
    // PR, so self-heal by dropping the preexistingProjectId: the spawn
    // proceeds and the journey-import worker mints a fresh project.
    let resolvedPreexistingId = preexistingProjectId;
    if (resolvedPreexistingId) {
      const proj = await ctx.db.get(resolvedPreexistingId);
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

    // Guard: same-workspace check for the DS override. The override row was
    // minted by `prepareImportDesignSystemRow` inside this same workspace,
    // but verify defensively in case the worker confuses ids across runs.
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

    // Re-point the reused project to the DS this push renders against. The
    // child row below is stamped with `designSystemIdOverride ?? run.designSystemId`;
    // if the preexisting project isn't also re-pointed to match, a re-push
    // leaves the project bound to the previous push's ephemeral DS. That old
    // ephemeral is superseded the moment this run's `dsRowOverrideId` advances,
    // so `_cleanupEphemeralDsSweep` reaps it, and the editor then throws
    // "<dsId> (not found)" when loading the preview. The fresh-mint path
    // (`mintProjectForRun`) binds `project.designSystemId` to the child's
    // `designSystemId`; this restores the same invariant on the attach path.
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
      // Source pinned to the change's headSha so the render reflects the
      // post-merge UI exactly. The journey-import worker will clone this same
      // ref independently, since it doesn't share the PR-review worker's
      // clone (different process lifetime), which is why the provider has
      // to travel with it rather than being re-derived.
      // A review of a checkout on this machine renders from that folder, as
      // the review read it.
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
      // Provenance: `mintProjectForRun` reads this to stamp the new
      // project with `source: 'pr-review'` + the PR coordinates so the
      // editor can render a PR badge on the project card.
      prReviewParentId: runId,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    // The child is queued for the worker. A parent waiting on its children
    // does not count against MAX_PARALLEL_RUNS, so the worker can claim the
    // child even with one slot (`services/journey-worker/src/index.ts`).
    return { childRunId };
  },
});

// Spawns a DS-build child for this PR-review run. Used by the worker when
// the survey detected that DS source files were touched (see
// `services/journey-worker/src/prReview/dsDiffCheck.ts`). The child is a
// DS-import run inserted directly at `status: 'publishing'`.
// The agent loop is skipped entirely because we already know what to build:
// the parent's canonical DS, with components/scope from the PR's checkout.
// The existing publish-claim path (`processPublishRun` in the journey
// worker) picks the row up, clones the PR at headSha, and runs
// `statecraft publish`. On completion, `completePublishRun` patches this
// parent's `dsRowOverrideId` so the worker's poll loop can hand off to the
// render-spawn phase.
//
// The `generatedManifest` pre-seeded here is a placeholder. The worker's
// PR-review branch in `processPublishRun.ts` reads the PR's actual
// `statecraft.yaml` from the clone and uses it as the publish manifest; it
// is populated here only because `prepareImportDesignSystemRow` requires
// a non-empty value to insert the new `designSystems` row.
//
// Service-token gated (`prreview:run`) and attemptId-fenced: supersession
// of the parent run cancels the child via `cancelChildren`.
export const spawnDsBuildChild = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    expectedAttemptId: v.string(),
  },
  handler: async (ctx, { serviceToken, runId, expectedAttemptId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'prreview:run');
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
      // A review of a checkout on this machine builds that folder in place,
      // as the review read it. The change may not be on the host yet.
      ...prReviewChildSource(run),
      frameworkHint: canonical.framework ?? 'react',
      // Placeholder so `prepareImportDesignSystemRow` can insert the
      // ephemeral DS row. The actual build manifest is read from the PR's
      // checkout by `processPublishRun.ts`'s PR-review branch. After
      // publish, `publishLiveManifestViaToken` overwrites the row's yaml
      // with whatever the daemon derived from the PR's manifest.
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

    // The worker claims this DS build like any other queued run. Same pattern
    // as `spawnJourneyImportChild`.

    return { childRunId };
  },
});

// Cascades cancellation to every non-terminal child journey-import run
// spawned by this PR-review run. Used by the worker when its parent run is
// cancelled mid-render, or when the parent's own worker fails before all
// children complete. Without this, children would continue to render and
// mint orphaned projects nobody is watching.
//
// Uses the `by_pr_review_parent` index on `runs`. Each non-
// terminal child is patched to `cancel_requested`; the journey-worker's
// existing pre/post-turn check then exits each one cleanly to `idle` or
// `failed` as their own loops permit.
//
// Also cascades to the DS-build child, if any: that one runs the publish
// shell and has no turn-loop, so it is patched directly to `failed`.
//
// Service-token gated, not attempt-fenced. By the time this is called, the
// worker has already decided to bow out; even if a newer attempt has since
// claimed the row, cancelling the older children is still the right thing
// to do, since their `headSha` no longer matches.
export const cancelChildren = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'prreview:run');
    // Journey-import and DS-build children both point back here through
    // `prReviewParentId`.
    const children = await ctx.db
      .query('runs')
      .withIndex('by_pr_review_parent', (q) => q.eq('prReviewParentId', runId))
      .collect();
    const now = Date.now();
    let cancelled = 0;
    let dsBuildCancelled = false;
    for (const child of children) {
      if (child.kind === 'journeyImport') {
        // `cancelRunRow` asks a held child to stop and ends an unheld one.
        if ((await cancelRunRow(ctx, child)) !== 'noop') cancelled++;
        continue;
      }
      if (child.kind !== 'dsImport') continue;
      // The DS-build child runs the publish shell, which has no turn loop to
      // react to `cancel_requested`, so it is failed directly. The cleanup
      // mutation then sees a terminal state.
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

// Deletes the ephemeral PR-scoped `designSystems` row this run minted (if
// any), after first re-pointing any preview projects that referenced it
// back at the parent's canonical DS. The preview projects outlive the
// PR-review run by design, since the sticky-comment links must stay openable,
// so they need a non-ephemeral DS to fall back to once the build artifacts
// disappear.
//
// Called by the worker in its `finally` after the run reaches done/failed,
// and by a safety-net cron for runs whose worker died mid-cleanup. Not
// attempt-fenced: cleanup must succeed on supersession (a stale worker
// finishing late shouldn't leave the row dangling).
//
// Idempotent: if `dsRowOverrideId` is already cleared, this is a no-op.
export const cleanupEphemeralDs = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'prreview:run');
    const parent = await getRunOfKind(ctx, runId, KIND);
    if (!parent) {
      throw err(ERROR_CODES.RUN_NOT_FOUND, 'Run not found');
    }
    if (!parent.dsRowOverrideId) {
      return { cleaned: false as const, reason: 'no_override' as const };
    }
    // v2 (buildMode === 'runner'): the ephemeral DS is the PR's actual
    // build snapshot. Preview links need to stay viewable past the run's
    // terminal state, since the preview shows what the PR's UI looks like,
    // not what the canonical (pre-PR) workspace DS looks like. So both the
    // delete and the project re-point are skipped. The row gets reaped
    // only when:
    //   - A new push to the same PR mints a new ephemeral; the cron
    //     sweep then sees the old row is superseded and reaps it.
    //   - (Future) a PR-closed signal explicitly invalidates the row.
    //
    // Legacy v1 (buildMode unset or 'worker') keeps the original delete-
    // and-re-point flow: ephemerals there exist only during render and
    // re-pointing to canonical was the documented "ephemeral served its
    // purpose" semantic. See the schema comment on
    // `designSystems.prReviewRunId` for the historical reasoning.
    if (parent.buildMode === 'runner') {
      return { cleaned: false as const, reason: 'runner_build_persists' as const };
    }

    const dsRow = await ctx.db.get(parent.dsRowOverrideId);
    if (!dsRow) {
      // Already deleted (maybe by an earlier cleanup or the safety-net cron).
      // Clear the parent's pointer so future cleanups short-circuit.
      await patchRun(ctx, runId, KIND, {
        dsRowOverrideId: undefined,
        updatedAt: Date.now(),
      });
      return { cleaned: false as const, reason: 'already_gone' as const };
    }

    // Sanity check: only delete rows that explicitly belong to this run.
    // Protects against a worker bug that passed the wrong runId.
    if (dsRow.prReviewRunId !== runId) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'pr-review-run-id-mismatch',
        message: `Refusing to clean DS row ${parent.dsRowOverrideId}: prReviewRunId ${dsRow.prReviewRunId ?? '<unset>'} does not match run ${runId}.`,
      });
    }

    // Re-point preview projects: every `projects` row in the parent's
    // workspace whose `designSystemId` points at the ephemeral row gets
    // patched back to the canonical DS so the editor still has something
    // to render against when the user clicks a sticky-comment preview
    // link after the run terminated.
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

    // Delete bundle blobs before the row itself so Convex storage GC
    // doesn't have to chase them. Each delete is best-effort: a missing
    // blob is not an error (could already be GC'd).
    if (dsRow.bundleStorageId) {
      try {
        await ctx.storage.delete(dsRow.bundleStorageId);
      } catch {
        // intentional swallow, see comment above
      }
    }
    if (dsRow.bundleCssStorageId) {
      try {
        await ctx.storage.delete(dsRow.bundleCssStorageId);
      } catch {
        // intentional swallow, see comment above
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

// Safety-net sweep for ephemeral PR-scoped DS rows whose parent reached
// terminal but `cleanupEphemeralDs` never ran (worker died mid-finally,
// network blip, etc.). Conservative: only deletes rows whose parent has
// been terminal for over an hour, so a worker that's actively cleaning up
// doesn't race this sweep.
//
// Wired to a 5-min cron in `convex/crons.ts`.
// How long a v2 (runner-built) ephemeral DS row outlives its terminal parent
// before the sweep reaps it. Long enough that a preview link stays viewable for
// the whole life of a code review and any follow-up discussion; short enough
// that a workspace doing continuous PR review doesn't accumulate a full manifest
// per PR forever.
const V2_EPHEMERAL_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// Cap the rows examined per sweep. The `by_is_ephemeral` range is the leaked
// set, so before the TTL above existed this `.collect()` grew without bound,
// putting the cleanup job on the same curve as the bug it exists to prevent.
// With a backlog to drain (any deployment upgrading to the TTL) an unbounded
// read would be the first thing to fall over. Self-reschedules while a full
// batch is consumed, so draining still completes in one invocation.
const SWEEP_BATCH = 200;

export const _cleanupEphemeralDsSweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const staleCutoff = now - 60 * 60 * 1000;
    const v2EphemeralCutoff = now - V2_EPHEMERAL_TTL_MS;
    // Reads only ephemeral rows via the dedicated `by_is_ephemeral` index.
    // Every PR-review-scoped row is stamped `isEphemeral: true` at insert
    // (schema `designSystems` + the mint / claim / import sites), so this
    // index range returns just the handful of in-flight ephemerals, close
    // to zero rows when idle.
    //
    // The previous implementation ran two full `designSystems` table scans
    // per sweep: `.withIndex('by_pr_review_run').filter(neq undefined)`
    // still walked every indexed row (the whole table), because `.filter()`
    // runs after the read, and the `pendingRows` query had no index at all.
    // At the old 5-min cadence that cost ~15 GB/month of DB read bandwidth
    // for a cleanup that almost always finds nothing.
    const ephemeralDsRows = await ctx.db
      .query('designSystems')
      .withIndex('by_is_ephemeral', (q) => q.eq('isEphemeral', true))
      .take(SWEEP_BATCH);
    let deleted = 0;
    let reassigned = 0;

    // Component-editing preview rows (issue #164) also carry `isEphemeral`
    // as the sweep's index discriminator, not a "reap me" marker, and they
    // are not PR-review rows, so must never be collected here. Their
    // lifetime is tied to the workspace's pending component edits, not to
    // a run going terminal (decision 6). They already fall outside both
    // partitions below (no `prReviewRunId`, no `pendingPrReview`);
    // excluding them up front makes that deliberate rather than a happy
    // accident that a future catch-all branch would quietly break.
    const sweepable = ephemeralDsRows.filter((r) => r.previewOfDesignSystemId === undefined);

    // Claimed ephemerals: linked to a prReviewRuns parent (`prReviewRunId` set).
    const ephemeralRows = sweepable.filter(
      (r) => r.prReviewRunId !== undefined,
    );
    // Pending-but-unclaimed ephemerals: rows minted by
    // `_mintEphemeralPublishTokenFromHttp` whose POST `/run` follow-up never
    // arrived (action killed mid-publish, GH UI cancel, network hiccup, etc.).
    // Signal: `pendingPrReview` is set and `prReviewRunId` is not (a
    // successful claim clears `pendingPrReview` and sets `prReviewRunId`, so
    // the two are mutually exclusive in steady state). No projects can
    // reference these yet (never linked to a parent; journey-import children
    // only spawn after the parent's render phase), so the loop below skips
    // the reassignment branch.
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
      // No parent → orphan; delete unconditionally.
      // Parent still running → leave alone, unless the parent's current
      //   `dsRowOverrideId` no longer points at this row, which means a
      //   newer push has superseded this ephemeral and it can be reaped now
      //   without waiting for the parent to terminate. Without this branch
      //   superseded ephemerals would only get cleaned when the whole
      //   prReviewRun eventually finished, leaving them around for hours.
      // Parent terminal but recent → worker may still be in its finally.
      // Parent terminal + stale → cleanup must have failed; delete now.
      if (parent) {
        const superseded =
          parent.dsRowOverrideId !== undefined &&
          parent.dsRowOverrideId !== dsRow._id;
        const terminal = parent.status === 'done' || parent.status === 'failed';
        if (!superseded) {
          if (!terminal) continue;
          // v2 ephemerals are the PR's snapshot, kept past parent terminal
          // so preview links stay viewable. Reap only happens on
          // supersession (covered above) or when an explicit PR-closed
          // signal arrives (future work). The same 1-hour staleness hatch
          // only applies to v1 ephemerals, which the worker is supposed to
          // delete inline anyway; this branch reaps the rare case where
          // that inline delete failed. For runner mode the parent never
          // triggers the inline delete (see the `runner_build_persists`
          // early-return in cleanupEphemeralDs), so the "stale ephemeral
          // means missed cleanup" inference doesn't hold.
          //
          // v2 rows outlive their parent on purpose so preview links stay
          // viewable (.claude/docs/pr-review.md); an earlier version kept
          // them forever, so every reviewed PR left a full-manifest row in
          // the customer's workspace permanently. They are now bounded
          // instead: viewable well beyond any PR's review life, then reaped.
          //
          // A TTL is used rather than a PR-closed signal because there is
          // no such signal: runs arrive via `POST /api/pr-reviews/run` from
          // a customer-side GitHub Action, with no `pull_request` webhook
          // anywhere in `convex/`. A closed-signal would require every
          // customer to update their workflow, and old workflows would
          // silently never send one. If one is added later it becomes an
          // addition on top of this, not a replacement for it.
          if (parent.buildMode === 'runner') {
            if (parent.updatedAt > v2EphemeralCutoff) continue;
          } else if (parent.updatedAt > staleCutoff) continue;
        }
      }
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

// One-shot backfill: stamp `isEphemeral: true` on any pre-existing ephemeral
// `designSystems` row minted before the `isEphemeral` discriminator landed.
// Without this, `_cleanupEphemeralDsSweep` (which now reads only via the
// `by_is_ephemeral` index) would never reap legacy in-flight ephemerals.
// Runs one full table scan, fine as a manual one-time invocation
// (`npx convex run prReviewRuns:_backfillIsEphemeral`), unlike the cron it
// supports. Idempotent: skips rows already stamped.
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
    childRunIds: v.array(v.id('runs')),
  },
  handler: async (ctx, { serviceToken, childRunIds }) => {
    const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (!resolved.scopes.includes('prreview:run')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:prreview:run' });
    }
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
      if (!row) {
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
        const proj = await ctx.db.get(row.projectId);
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
// Dev helpers (admin-invoked via `npx convex run`). Useful for smoke tests
// without a real GitHub Action.
// -----------------------------------------------------------------------------

export const _devGetStatus = internalMutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    // Pulls the DS-build child + ephemeral DS row inline so a single
    // `_devGetStatus` call shows the full ephemeral-DS state machine
    // without three follow-up `convex data` queries.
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

// Seed a `prReviewRuns` row for smoke-testing the ephemeral-DS flow
// without a real GitHub PR. Caller provides workspace + canonical DS;
// everything else is stubbed with sentinel values that won't collide
// with real runs. The returned `attemptId` must be threaded through any
// follow-up `spawnDsBuildChild` / `cleanupEphemeralDs` calls.
//
// The created row sits at `status: 'surveying'` by default so the next
// natural step is `spawnDsBuildChild` (mirrors the real worker's flow:
// survey done → DS-build phase). Pass `status` to start it elsewhere.
//
// Looks up an existing `workspaceApiTokens` row for `createdByTokenId`
// (the schema requires one). If none exists in the workspace, this throws:
// create one via the editor's API tokens UI or `tokens create` CLI
// first.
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

// Simulates `completePublishRun` against the DS-build child this PR-review
// run spawned. Avoids needing the journey-worker running for the smoke
// test, and calls the real `completePublishRun` mutation under the hood so
// the parent-side state-machine transitions (dsBuildStatus → done,
// dsRowOverrideId set, status → rendering) are exercised against the
// real production code path.
//
// Creates an ephemeral `designSystems` row first (mimics what
// `prepareImportDesignSystemRow` would have done), then calls
// `completePublishRun` against the child. Result: parent ends up at
// `rendering` with a real ephemeral DS row attached, ready to test
// `cleanupEphemeralDs`.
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
    // We tolerate `failed` because the standing worker often races our seed
    // helpers: it claims the publishing row, fails on the fake GitHub repo,
    // and the smoke test still wants to drive the parent-side state machine.
    const canonical = await ctx.db.get(parent.designSystemId);
    if (!canonical) throwAppError('NOT_FOUND', { resource: 'design-system', hint: 'canonical-missing' });

    // Mimic `prepareImportDesignSystemRow`: insert an ephemeral DS row
    // with `prReviewRunId` set. We pick a deterministic slug suffix so a
    // re-run of this helper after a cleanup doesn't collide.
    const slug = `${canonical.slug}-devsmoke-${parent.dsBuildChildId.slice(-6)}`;
    const now = Date.now();
    // Read through the body table: for a migrated canonical row the columns
    // are stale, and the smoke helper is meant to mirror the real import path.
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

    // Mimic `completePublishRun`'s patch of both rows. This intentionally
    // duplicates a few lines from `completePublishRun` rather than calling
    // it, since `completePublishRun` is service-token-gated and an internal-
    // mutation caller has no token in scope.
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

// Dev helper: force a run into `cancel_requested` without user-auth.
// Mirrors `cancel` but for `convex run` / smoke-test scenarios where no
// user is in scope. Worker's turn-boundary check picks this up the same
// way as the user-auth path.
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
