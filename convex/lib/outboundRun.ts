// Shared substance of the outbound run lifecycle (issue #219). `proposalRuns.ts`
// and `exportRuns.ts` are two copies of the same state machine (two kinds of
// `runs` row) that differ only by status union and a handful of output fields.
// Convex codegen requires each query/mutation/action to stay its own registered
// export with a static `args` validator, and Convex's typed DB ops (`db.get`/`insert`/`patch`/
// `query(table).withIndex`) do not survive being made generic over the run-table
// literal without `as any`, so the thin registration, arg-validator and
// DB-access shells stay per-module. The security-critical logic riding on top of
// those shells does not have to be duplicated: the attempt-fencing throw, the
// terminal + `cancel_requested` transition guard, the GitHub-install gate, the
// project→DS resolution, and the prompt-drain computation. Those live here,
// concrete-typed with no generics and no casts, and both modules call in.
//
// The least-privilege token mint used to live here too; issue #207 moved it to
// `lib/gitCredential.ts`, where it became one arm of a two-provider resolver.
//
// See .claude/docs/proposal.md + export.md + agent-security.md.

import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { throwAppError } from './appErrors';
import { readDesignSystemBody } from './designSystemBodies';
import { ensureAttemptId as ensureAttemptIdCore } from './attemptId';
import { parseOwnerRepo } from './repoPath';
import { bundleUrlsForWorker } from './bundlePeers';
import { assertGitRepoSource, findGithubTokenConnection, findServerInstallationForOwner } from './gitCredential';

// `owner/name`, GitHub's strict two-segment form. The implementation moved to
// the dependency-free `lib/repoPath.ts` (issue #207) so the journey-worker can
// import the same parser instead of keeping its own copy; re-exported here
// because half the codebase already imports it from this module.
export { parseOwnerRepo, parseRepoPath, githubOwnerOf } from './repoPath';

// Attempt fencing for the outbound families. A refinement re-dispatch bumps the
// attemptId, so a stale worker still mid-generation on the prior attempt is
// rejected on its next fenced write and bows out. Preserves the exact
// `[stale_attempt] …` message the worker's `isStaleAttemptError` matches.
export function ensureOutboundAttemptId(
  row: { attemptId?: string },
  expectedAttemptId: string,
  resource: 'proposal' | 'export',
): void {
  ensureAttemptIdCore(row, expectedAttemptId, (message) =>
    throwAppError('CONFLICT', {
      resource,
      hint: 'stale-attempt',
      message: `[stale_attempt] ${message}`,
    }),
  );
}

// The terminal + `cancel_requested` transition guard, extracted verbatim from
// both `update` handlers (issue #219 explicitly calls this out). No-op when the
// patch does not move status. A cancel that lands mid-run flips the row to
// `cancel_requested`; the next bare phase update trips the second branch, which
// the worker classifies via `isCancelStateError` (hint `cancel-state-transition`)
// to finalize a clean cancelled state, so do not reword that hint.
export function assertStatusTransition(
  currentStatus: string,
  nextStatus: string | undefined,
  resource: 'proposal' | 'export',
): void {
  if (nextStatus === undefined) return;
  if (currentStatus === 'done' || currentStatus === 'failed') {
    throwAppError('CONFLICT', {
      resource,
      hint: 'terminal-state',
      message: `Cannot transition out of terminal state ${currentStatus}.`,
    });
  }
  if (
    currentStatus === 'cancel_requested' &&
    nextStatus !== 'idle' &&
    nextStatus !== 'failed' &&
    nextStatus !== 'done'
  ) {
    throwAppError('CONFLICT', {
      resource,
      hint: 'cancel-state-transition',
      message: `From cancel_requested, only idle/failed/done are allowed (got ${nextStatus}).`,
    });
  }
}

// Resolve the source project's DS row and framework, stamped onto the run at
// create time and never client-trusted. Plain-HTML projects resolve no DS row,
// so the result is undefined.
export async function resolveProjectDesign(
  ctx: MutationCtx,
  project: Doc<'projects'>,
): Promise<{ designSystemId?: Id<'designSystems'>; framework: 'react' | 'vue' }> {
  const framework = project.framework ?? 'react';
  const dsId = ctx.db.normalizeId('designSystems', project.designSystemId);
  if (!dsId) return { framework };
  const ds = await ctx.db.get(dsId);
  if (!ds || ds.workspaceId !== project.workspaceId) return { framework };
  return { designSystemId: ds._id, framework: ds.framework ?? framework };
}

// Mandatory GitHub access gate at create time. Publishing an issue / opening a
// PR needs a token, so the user must hold either a non-suspended App install on
// the repo owner or a working GitHub personal access token. `verb` is the only
// wording that differs between the families. The install is checked first and
// is what the messages name when there is an App to install; on a server with
// no GitHub App they name the token instead.
export async function assertGithubInstall(
  ctx: MutationCtx,
  userId: Id<'users'>,
  repoOwner: string,
  opts: {
    resource: 'proposal' | 'export' | 'design-system';
    verb: 'proposing' | 'exporting' | 'connecting';
  },
): Promise<void> {
  const installs = await ctx.db
    .query('githubInstallations')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  const match = installs.find(
    (i) => i.accountLogin.toLowerCase() === repoOwner.toLowerCase(),
  );
  if (match && match.suspendedAt == null) return;
  const token = await findGithubTokenConnection(ctx, userId);
  if (token && !token.requiresReconnect) return;
  // An installation someone else on the server made serves them too.
  if (await findServerInstallationForOwner(ctx, userId, repoOwner)) return;

  if (token?.requiresReconnect && !match) {
    throwAppError('PRECONDITION', {
      resource: opts.resource,
      hint: 'github-token-needs-reconnect',
      action: 'reconnect-github',
      message: 'GitHub no longer accepts your token. Add a new one under Account → Integrations, then try again.',
    });
  }
  if (match) {
    throwAppError('PRECONDITION', {
      resource: opts.resource,
      hint: 'github-suspended',
      action: 'reconnect-github',
      message: `The GitHub App on "${repoOwner}" is suspended. Turn it back on in GitHub, or add a GitHub token under Account → Integrations, then try again.`,
    });
  }
  const hasApp = !!process.env.GITHUB_APP_SLUG;
  throwAppError('PRECONDITION', {
    resource: opts.resource,
    hint: 'github-not-connected',
    action: 'reconnect-github',
    message: hasApp
      ? `Connect GitHub before ${opts.verb} to "${repoOwner}". Install the GitHub App on it, or add a GitHub token, under Account → Integrations.`
      : `Connect GitHub before ${opts.verb} to "${repoOwner}". Add a GitHub token under Account → Integrations.`,
  });
}

/**
 * Validate a caller-supplied outbound `repoSource` and return the normalized
 * object to store (issue #207). The one create-time gate for both outbound
 * families and both arms.
 *
 * A GitHub run that writes needs GitHub access before it is queued: publishing
 * an issue or opening a PR needs a token. A GitHub run that only reads the repo
 * does not, because a public repository clones with no token. The `git` arm's
 * gate lives in `assertGitRepoSource`, which checks the host is safe and the
 * credential exists.
 */
export async function resolveOutboundRepoSource(
  ctx: MutationCtx,
  userId: Id<'users'>,
  input: {
    kind: 'github' | 'git';
    repo?: string;
    ref?: string;
    host?: string;
    repoPath?: string;
    connectionId?: Id<'gitConnections'>;
  },
  opts: {
    resource: 'proposal' | 'export' | 'design-system';
    verb: 'proposing' | 'exporting' | 'connecting';
    /** True when this run writes to the repo (opens a PR, posts an issue). */
    writes: boolean;
  },
): Promise<{
  kind: 'github' | 'git';
  repo?: string;
  ref?: string;
  host?: string;
  repoPath?: string;
  gitProvider?: 'gitlab' | 'generic';
  connectionId?: Id<'gitConnections'>;
}> {
  const ref = input.ref?.trim() || undefined;
  if (input.kind === 'git') {
    const resolved = await assertGitRepoSource(ctx, userId, input, opts.resource);
    // We can clone from any host over plain git, but writing back needs that
    // host's REST API, and there is no generic one. GitLab has an
    // implementation; Gitea and Bitbucket do not yet. Refuse at create time
    // rather than letting a run clone, read the design, spend an agent loop and
    // only then discover it has nowhere to put the result.
    if (opts.writes && resolved.gitProvider !== 'gitlab') {
      throwAppError('PRECONDITION', {
        resource: opts.resource,
        hint: 'git-write-unsupported',
        message: `Statecraft can read from ${resolved.host}, but can't open a merge request there — only GitHub and GitLab support that today. A Markdown, Linear or Notion handoff will still get a plan out of it.`,
      });
    }
    return { kind: 'git', ref, ...resolved };
  }
  const parsed = input.repo ? parseOwnerRepo(input.repo) : null;
  if (!parsed) {
    throwAppError('VALIDATION', { resource: opts.resource, hint: 'bad-repo-spec' });
  }
  if (requiresGithubAccessAtCreate(opts)) {
    await assertGithubInstall(ctx, userId, parsed!.owner, opts);
  }
  return { kind: 'github', repo: `${parsed!.owner}/${parsed!.repo}`, ref };
}

/**
 * Whether a GitHub run needs GitHub access before it is queued. Only a run
 * that writes to the repository does. A run that only reads it, such as a
 * Markdown plan, clones with no token first, and the worker asks for a token
 * only when GitHub refuses the read (`runOutboundProcessor.ts`).
 */
export function requiresGithubAccessAtCreate(opts: { writes: boolean }): boolean {
  return opts.writes;
}

// The DS scope projection returned by both modules' `getDsForRun`. It lets the
// worker's `read_design` reconcile Statecraft component names against the repo's
// real imports. Null when the run resolved no DS row (plain HTML) or the row is
// gone. Operates on the `designSystems` table only, not the run table.
export async function loadDsProjectionForRun(
  ctx: QueryCtx,
  designSystemId: Id<'designSystems'> | undefined,
): Promise<{
  yaml: string;
  framework: 'react' | 'vue';
  bundleExports: string[];
  hasFrame: boolean;
  bundleJsUrl: string | null;
  bundleCssUrl: string | null;
} | null> {
  if (!designSystemId) return null;
  const ds = await ctx.db.get(designSystemId);
  if (!ds) return null;
  const { bundleJsUrl, bundleCssUrl } = await bundleUrlsForWorker(ctx.storage, ds);
  const dsBody = await readDesignSystemBody(ctx, ds);
  return {
    yaml: dsBody.yaml,
    framework: ds.framework ?? 'react',
    bundleExports: ds.bundleExports ?? [],
    hasFrame: ds.hasFrame ?? false,
    bundleJsUrl,
    bundleCssUrl,
  };
}

// Prompt-drain computation shared by both `drainQueuedPrompts` mutations: mark
// every unconsumed prompt `consumedAt = now` and hand back the drained texts.
// Pure; the caller owns the `ctx.db.patch(runId, { queuedUserPrompts })` write.
export function drainPrompts(
  prompts: Array<{ id: string; text: string; ts: number; consumedAt?: number }>,
  now: number,
): {
  next: Array<{ id: string; text: string; ts: number; consumedAt?: number }>;
  drained: Array<{ id: string; text: string; ts: number }>;
} {
  const drained = prompts.filter((p) => p.consumedAt === undefined);
  if (drained.length === 0) return { next: prompts, drained: [] };
  const next = prompts.map((p) => (p.consumedAt === undefined ? { ...p, consumedAt: now } : p));
  return { next, drained: drained.map((p) => ({ id: p.id, text: p.text, ts: p.ts })) };
}
