import { v } from '../server/runtime/values';
import { internalMutation, mutation } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { throwAppError } from './lib/appErrors';
import { isTerminal } from './lib/runs';
import { shouldTouchLastUsed } from './lib/serviceTokenUse';

const TOKEN_PREFIX = 'sct_';

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const view = new Uint8Array(buf);
  let hex = '';
  for (const b of view) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function newPlaintextToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return TOKEN_PREFIX + base64UrlEncode(bytes);
}

// Internal mutation that mints a service token. The local stack calls it when
// it starts and hands the token to the worker (`scripts/local/stack.mjs`). The
// plaintext is returned exactly once in the response payload.
//
// `scopes` is an array so a single worker process can carry both `journey:run`
// (for journey-import + DS-import runs) and `prreview:run` (for PR-review
// runs) with one token.
export const mint = internalMutation({
  args: {
    name: v.string(),
    scopes: v.array(
      v.union(v.literal('journey:run'), v.literal('prreview:run')),
    ),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, { name, scopes, expiresAt }) => {
    const trimmed = name.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'token', hint: 'name-empty' });
    if (trimmed.length > 64) throwAppError('VALIDATION', { resource: 'token', hint: 'name-too-long' });
    if (scopes.length === 0) throwAppError('VALIDATION', { resource: 'token', hint: 'no-scopes' });
    const plaintext = newPlaintextToken();
    const tokenHash = await sha256Hex(plaintext);
    const tokenId = await ctx.db.insert('serviceTokens', {
      name: trimmed,
      tokenHash,
      scopes,
      createdAt: Date.now(),
      expiresAt,
    });
    return { tokenId, token: plaintext };
  },
});

// Internal mutation for revocation. Same admin flow:
//   npx backend run serviceTokens:revoke '{"tokenId":"<id>"}'
export const revoke = internalMutation({
  args: { tokenId: v.id('serviceTokens') },
  handler: async (ctx, { tokenId }) => {
    const row = await ctx.db.get(tokenId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'token' });
    if (row.revokedAt !== undefined) return;
    await ctx.db.patch(tokenId, { revokedAt: Date.now() });
  },
});

export type ServiceTokenScope = 'journey:run' | 'prreview:run';

// There are two kinds of service token.
//
// - The worker token has no `runId`. The stack mints one when it starts. It
//   claims work, and runs the jobs that belong to the whole server: "Update
//   from repo", the health check and the boot sweep.
// - A run token has a `runId`. `claimAny` mints one for each run it hands out.
//   It works only on that run, so it cannot read or change anyone else's work.
//
// Neither kind is accepted where the other is expected. Every function that
// takes a service token calls one of the four checks below. `resolve` and
// `peek` are private to this file, so a check cannot leave out which kind it
// wants.

/**
 * How long a run token works. Longer than the longest run limit
 * (`RUN_TIMEOUT_MS` in the worker's `runEnvelope.ts`). The worker deletes the
 * token when the run ends, so this covers a worker that stopped.
 */
export const RUN_TOKEN_TTL_MS = 3 * 60 * 60 * 1000;

async function peek(ctx: QueryCtx | MutationCtx, raw: string): Promise<Doc<'serviceTokens'> | null> {
  const bearer = normalizeBearer(raw);
  if (!bearer.startsWith(TOKEN_PREFIX)) return null;
  const tokenHash = await sha256Hex(bearer);
  const row = await ctx.db
    .query('serviceTokens')
    .withIndex('by_token_hash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!row) return null;
  if (row.revokedAt !== undefined) return null;
  if (row.expiresAt !== undefined && row.expiresAt < Date.now()) return null;
  return row;
}

async function resolve(ctx: MutationCtx, raw: string): Promise<Doc<'serviceTokens'> | null> {
  const row = await peek(ctx, raw);
  if (!row) return null;
  const now = Date.now();
  if (shouldTouchLastUsed(row.lastUsedAt, now)) await ctx.db.patch(row._id, { lastUsedAt: now });
  return row;
}

/** `null` for `runId` asks for the worker token. */
function check(
  row: Doc<'serviceTokens'> | null,
  runId: string | null,
  scope: ServiceTokenScope | undefined,
): Doc<'serviceTokens'> {
  if (!row) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (runId === null && row.runId !== undefined) throwAppError('TOKEN_INVALID', { hint: 'not-a-worker-token' });
  if (runId !== null && row.runId !== runId) throwAppError('TOKEN_INVALID', { hint: 'wrong-run' });
  if (scope !== undefined && !row.scopes.includes(scope)) {
    throwAppError('TOKEN_INVALID', { hint: `missing-scope:${scope}` });
  }
  return row;
}

/** Require the token minted for `runId`. For mutations. */
export async function requireRunToken(
  ctx: MutationCtx,
  serviceToken: string,
  runId: string,
  scope?: ServiceTokenScope,
): Promise<void> {
  check(await resolve(ctx, serviceToken), runId, scope);
}

/** Require the token minted for `runId`. For queries, so it writes nothing. */
export async function peekRunToken(
  ctx: QueryCtx | MutationCtx,
  serviceToken: string,
  runId: string,
  scope?: ServiceTokenScope,
): Promise<void> {
  check(await peek(ctx, serviceToken), runId, scope);
}

/**
 * Require the token minted for `runId`, and that the run has not ended. For
 * the queries that hand out a key or a credential.
 */
export async function peekLiveRunToken(
  ctx: QueryCtx | MutationCtx,
  serviceToken: string,
  runId: string,
  scope?: ServiceTokenScope,
): Promise<void> {
  await peekRunToken(ctx, serviceToken, runId, scope);
  const id = ctx.db.normalizeId('runs', runId);
  const run = id ? await ctx.db.get(id) : null;
  if (!run || isTerminal(run.status)) throwAppError('TOKEN_INVALID', { hint: 'run-ended' });
}

/** Require the worker token. For mutations. */
export async function requireWorkerToken(
  ctx: MutationCtx,
  serviceToken: string,
  scope?: ServiceTokenScope,
): Promise<{ scopes: ServiceTokenScope[] }> {
  return { scopes: check(await resolve(ctx, serviceToken), null, scope).scopes };
}

/** Require the worker token. For queries, so it writes nothing. */
export async function peekWorkerToken(
  ctx: QueryCtx | MutationCtx,
  serviceToken: string,
  scope?: ServiceTokenScope,
): Promise<{ scopes: ServiceTokenScope[] }> {
  return { scopes: check(await peek(ctx, serviceToken), null, scope).scopes };
}

/** Mint the token for one claimed run. The plaintext is returned only here. */
export async function mintRunToken(
  ctx: MutationCtx,
  runId: Id<'runs'>,
  scope: ServiceTokenScope,
): Promise<string> {
  // A run claimed again gets a new token, and the one from its last attempt
  // stops working.
  for (const old of await ctx.db
    .query('serviceTokens')
    .withIndex('by_run', (q) => q.eq('runId', runId))
    .collect()) {
    await ctx.db.delete(old._id);
  }
  const token = newPlaintextToken();
  const now = Date.now();
  await ctx.db.insert('serviceTokens', {
    name: 'run',
    tokenHash: await sha256Hex(token),
    scopes: [scope],
    runId,
    createdAt: now,
    expiresAt: now + RUN_TOKEN_TTL_MS,
  });
  return token;
}

/**
 * Delete a run token. The worker calls this with the token itself when the
 * run's processor has finished. A token that is already gone is not an error.
 */
export const releaseRunToken = mutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    const row = await peek(ctx, serviceToken);
    if (row?.runId !== undefined) await ctx.db.delete(row._id);
  },
});

/** Delete up to `limit` run tokens. The boot sweep calls this, when no run is held. */
export async function deleteRunTokens(ctx: MutationCtx, limit: number): Promise<number> {
  const rows = await ctx.db
    .query('serviceTokens')
    .withIndex('by_run', (q) => q.gt('runId', undefined))
    .take(limit);
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}

// Convenience: take a free-form bearer string off an HTTP-style header and
// strip the `Bearer ` prefix if present. Mostly cosmetic for v1, but lets
// the worker stuff its env var directly into a mutation arg without
// post-processing.
export function normalizeBearer(raw: string): string {
  return raw.trim().replace(/^Bearer\s+/i, '');
}

// Exposed as a public mutation so an unauthenticated worker process can
// validate its token before issuing any other call. Returns `{ ok: true,
// scopes }` on success, or throws. It is a mutation rather than a query
// deliberately: the same call also patches `lastUsedAt`, giving us a free
// liveness signal on the token even if the worker is idle.
//
// The validator only requires the token to resolve (and be unrevoked /
// unexpired). Scope-specific checks happen in the individual mutations
// that need them. This lets a worker process carrying both `journey:run`
// and `prreview:run` validate once at boot and then dispatch to either
// queue without re-validating per-claim.
export const validate = mutation({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    const resolved = await requireWorkerToken(ctx, serviceToken);
    if (resolved.scopes.length === 0) {
      throwAppError('TOKEN_INVALID', { hint: 'no-scopes' });
    }
    return { ok: true as const, scopes: resolved.scopes };
  },
});
