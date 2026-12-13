// Requests that send a git access token to a git host, run by the worker.
//
// Convex cannot look up a host's address before it connects. So it cannot
// tell whether `http://git.corp:3000` is on a private network, where sending a
// token over http is acceptable, or on the internet, where it is not. The
// worker can. It resolves the name, checks every address against the
// private-address rules, and connects only to an address it checked
// (`services/journey-worker/src/gitHostRequests/`).
//
// The worker already holds the service token and subscribes to Convex for its
// run queue (`workerClaims.nextClaimable`). This queue works the same way:
//
// 1. A Convex action calls `runOnWorker`. It encrypts the token with the
//    `gitConnections` key and adds a row here.
// 2. The worker sees the row through `nextQueued`, claims it with `claim`
//    (which decrypts the token for the worker only), sends the requests and
//    writes what it found with `complete`. The result holds no token.
// 3. `runOnWorker` polls the row, deletes it and returns the result.
//
// The browser never sees a token: the actions that call this return only the
// result. A row lives for one request. A row left behind by an action that
// died is deleted by the next `_enqueue`.
//
// A claim is a lease (`GIT_HOST_LEASE_MS`). When the worker that claimed a row
// restarts before it answers, the lease runs out and the next claim takes the
// row again. The worker ends every job within `GIT_HOST_JOB_DEADLINE_MS`, and
// the action waits long enough for a second claim to finish.

import { v } from 'convex/values';
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { normalizeBearer, peekServiceToken, requireServiceToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { decryptConnectionToken, encryptConnectionSecret } from './lib/gitConnectionSecrets';
import type { GitHostJob, GitHostJobResult } from './lib/gitHostProbes';
import { GIT_HOST_WAIT_MS, leaseExpired, noAnswerError } from './lib/gitHostLease';

const KIND = v.union(
  v.literal('verify'),
  v.literal('gitlabProjects'),
  v.literal('githubUser'),
  v.literal('githubRepos'),
  v.literal('refs'),
);
const SCHEME = v.union(v.literal('x-access-token'), v.literal('oauth2'), v.literal('basic'), v.literal('bearer'));

/** How long an action waits for the worker. See `convex/lib/gitHostLease.ts`. */
const WAIT_MS = GIT_HOST_WAIT_MS;
/** Rows older than this are left over from an action that died. */
const STALE_MS = 10 * 60_000;

/** The oldest queued request, or null. The worker subscribes to this. */
export const nextQueued = query({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }): Promise<Id<'gitHostRequests'> | null> => {
    const token = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!token || !token.scopes.includes('journey:run')) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    const row = await ctx.db
      .query('gitHostRequests')
      .withIndex('by_status', (q) => q.eq('status', 'queued'))
      .first();
    return row?._id ?? null;
  },
});

export const _claim = internalMutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }): Promise<Doc<'gitHostRequests'> | null> => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const now = Date.now();
    const queued = await ctx.db
      .query('gitHostRequests')
      .withIndex('by_status', (q) => q.eq('status', 'queued'))
      .first();
    // A running row whose lease ran out belongs to a worker that restarted.
    const row =
      queued ??
      (
        await ctx.db
          .query('gitHostRequests')
          .withIndex('by_status', (q) => q.eq('status', 'running'))
          .take(20)
      ).find((r) => leaseExpired(r, now)) ??
      null;
    if (!row) return null;
    await ctx.db.patch(row._id, { status: 'running', claimedAt: now });
    return row;
  },
});

/**
 * Claim the oldest queued request. Returns it with its token in plaintext,
 * over the service-token channel only, the same way `getRepoCredentialForRun`
 * hands a run its token. Null when nothing is queued.
 */
export const claim = action({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }): Promise<{ id: Id<'gitHostRequests'>; job: GitHostJob } | null> => {
    const row: Doc<'gitHostRequests'> | null = await ctx.runMutation(internal.gitHostRequests._claim, {
      serviceToken,
    });
    if (!row) return null;
    const token = await decryptConnectionToken({ ciphertext: row.ciphertext, iv: row.iv });
    return { id: row._id, job: jobFromRow(row, token) };
  },
});

function jobFromRow(row: Doc<'gitHostRequests'>, token: string): GitHostJob {
  const missing = (field: string): never =>
    throwAppError('INTERNAL', { hint: 'git-host-request-incomplete', message: `Git host request ${row._id} has no ${field}.` });
  switch (row.kind) {
    case 'verify': {
      const scheme = row.scheme ?? missing('scheme');
      if (scheme === 'x-access-token') missing('stored scheme');
      return {
        kind: 'verify',
        target: row.target,
        repoPath: row.repoPath ?? missing('repoPath'),
        scheme: scheme as Exclude<typeof scheme, 'x-access-token'>,
        username: row.username,
        provider: row.provider ?? 'generic',
        token,
      };
    }
    case 'refs':
      return {
        kind: 'refs',
        target: row.target,
        repoPath: row.repoPath ?? missing('repoPath'),
        scheme: row.scheme ?? missing('scheme'),
        username: row.username,
        token,
      };
    default:
      return { kind: row.kind, target: row.target, token };
  }
}

/** The worker's answer. `result` must hold no token. */
export const complete = mutation({
  args: { serviceToken: v.string(), id: v.id('gitHostRequests'), result: v.any() },
  handler: async (ctx, { serviceToken, id, result }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await ctx.db.get(id);
    // Gone means the action stopped waiting and deleted it.
    if (!row || row.status !== 'running') return;
    await ctx.db.patch(id, { status: 'done', result });
  },
});

export const _enqueue = internalMutation({
  args: {
    kind: KIND,
    target: v.string(),
    repoPath: v.optional(v.string()),
    scheme: v.optional(SCHEME),
    username: v.optional(v.string()),
    provider: v.optional(v.union(v.literal('gitlab'), v.literal('generic'))),
    ciphertext: v.string(),
    iv: v.string(),
  },
  handler: async (ctx, args): Promise<Id<'gitHostRequests'>> => {
    const now = Date.now();
    const stale = await ctx.db
      .query('gitHostRequests')
      .withIndex('by_created', (q) => q.lt('createdAt', now - STALE_MS))
      .take(20);
    for (const row of stale) await ctx.db.delete(row._id);
    return await ctx.db.insert('gitHostRequests', { ...args, status: 'queued', createdAt: now });
  },
});

export const _get = internalQuery({
  args: { id: v.id('gitHostRequests') },
  handler: async (
    ctx,
    { id },
  ): Promise<{ status: Doc<'gitHostRequests'>['status']; claimedAt?: number; result: unknown } | null> => {
    const row = await ctx.db.get(id);
    return row ? { status: row.status, claimedAt: row.claimedAt, result: row.result } : null;
  },
});

export const _remove = internalMutation({
  args: { id: v.id('gitHostRequests') },
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id)) await ctx.db.delete(id);
  },
});

/**
 * Have the worker send `job`, and wait for what it found. Throws when the
 * worker does not answer in time, with a message that says whether a worker
 * picked the request up. A failure the worker reports, such as a host it
 * refused or one that did not answer within the job deadline, comes back as
 * `{ ok: false, reason, message }`.
 */
export async function runOnWorker(ctx: ActionCtx, job: GitHostJob): Promise<GitHostJobResult> {
  const { token, ...rest } = job;
  const { ciphertext, iv } = await encryptConnectionSecret(token);
  const id: Id<'gitHostRequests'> = await ctx.runMutation(internal.gitHostRequests._enqueue, {
    ...rest,
    ciphertext,
    iv,
  });
  const deadline = Date.now() + WAIT_MS;
  let delay = 100;
  let last: { status: 'queued' | 'running' | 'done'; claimedAt?: number; result: unknown } | null = null;
  try {
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 1000);
      last = await ctx.runQuery(internal.gitHostRequests._get, { id });
      if (last?.status === 'done') return last.result as GitHostJobResult;
    }
  } finally {
    await ctx.runMutation(internal.gitHostRequests._remove, { id });
  }
  const { hint, message } = noAnswerError(last);
  return throwAppError('EXTERNAL_SERVICE', { resource: 'git-connection', hint, message });
}

/** Throw the failure the worker reported, as an error the page can show. */
export function throwWorkerFailure(result: Extract<GitHostJobResult, { ok: false }>, host: string): never {
  if (result.reason === 'unreachable') {
    return throwAppError('EXTERNAL_SERVICE', {
      resource: 'git-connection',
      hint: 'host-unreachable',
      message: `Statecraft could not reach ${host}. Check the host is right and that the Statecraft server can reach it.`,
    });
  }
  return throwAppError('VALIDATION', {
    resource: 'git-connection',
    hint: `host-${result.reason}`,
    message: result.message,
  });
}
