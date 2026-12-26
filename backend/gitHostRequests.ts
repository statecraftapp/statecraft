// Worker-executed git host requests (`gitHostRequests` queue).
// Actions enqueue requests with an encrypted token; the worker claims them under
// a `GIT_HOST_LEASE_MS` lease, decrypts over the service-token channel, validates
// resolved DNS addresses against SSRF/private-network rules, and writes back a
// token-free result. Stale rows from dead actions are pruned on `_enqueue`.

import { v } from '../server/runtime/values';
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { peekWorkerToken, requireWorkerToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { decryptConnectionToken } from './lib/gitConnectionSecrets';
import type { GitHostJob, GitHostJobResult } from './lib/gitHostProbes';
import { GIT_HOST_WAIT_MS, leaseExpired } from './lib/gitHostLease';
import { gitHostOptions } from './lib/ssrfGuard';
import { executeGitHostJob } from '../server/runtime/guardedGitFetch';

const KIND = v.union(
  v.literal('verify'),
  v.literal('gitlabProjects'),
  v.literal('githubUser'),
  v.literal('githubRepos'),
  v.literal('refs'),
);
const SCHEME = v.union(v.literal('x-access-token'), v.literal('oauth2'), v.literal('basic'), v.literal('bearer'));

/** How long an action waits for the worker. See `backend/lib/gitHostLease.ts`. */
const WAIT_MS = GIT_HOST_WAIT_MS;
/** Rows older than this are left over from an action that died. */
const STALE_MS = 10 * 60_000;

/** The oldest queued request, or null. The worker subscribes to this. */
export const nextQueued = query({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }): Promise<Id<'gitHostRequests'> | null> => {
    await peekWorkerToken(ctx, serviceToken, 'journey:run');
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
    await requireWorkerToken(ctx, serviceToken, 'journey:run');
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
    await requireWorkerToken(ctx, serviceToken, 'journey:run');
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
 * Execute `job` directly in-process via DNS-pinned, SSRF-guarded `node:dns` +
 * `node:http(s)` without bouncing through the database `gitHostRequests` queue.
 */
export async function runOnWorker(_ctx: ActionCtx, job: GitHostJob): Promise<GitHostJobResult> {
  return executeGitHostJob(
    job,
    { ssrf: gitHostOptions(process.env) },
    WAIT_MS,
  );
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
