import { v } from 'convex/values';
import { internalMutation, mutation } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { throwAppError } from './lib/appErrors';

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

// Internal mutation invoked by a Statecraft admin via the Convex CLI:
//   npx convex run serviceTokens:mint '{"name":"journey-worker-prod","scope":"journey:run"}'
// The plaintext is returned exactly once in the response payload, so capture it
// from the CLI output and copy to the worker's deployment secret immediately.
//
// `scopes` is an array so a single worker process can carry both `journey:run`
// (for journey-import + DS-import runs) and `prreview:run` (for PR-review
// runs) without operators having to provision two tokens. The CLI accepts a
// comma-separated string for convenience.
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
//   npx convex run serviceTokens:revoke '{"tokenId":"<id>"}'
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

export interface ResolvedServiceToken {
  tokenId: Id<'serviceTokens'>;
  scopes: ServiceTokenScope[];
}

// Resolves a plaintext bearer token to its (tokenId, scopes). Returns null on
// any failure mode (unknown, revoked, expired). Patches `lastUsedAt` as a
// side-effect, so read-only callers should use `peekServiceToken` instead.
//
// Callers also need to verify the token carries the scope they require, e.g.
//   const resolved = await requireServiceToken(ctx, args.serviceToken, 'journey:run');
// see `requireServiceToken` below for the canonical entry point.
export async function resolveServiceToken(
  ctx: MutationCtx,
  bearer: string,
): Promise<ResolvedServiceToken | null> {
  if (!bearer.startsWith(TOKEN_PREFIX)) return null;
  const tokenHash = await sha256Hex(bearer);
  const row = await ctx.db
    .query('serviceTokens')
    .withIndex('by_token_hash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!row) return null;
  if (row.revokedAt !== undefined) return null;
  if (row.expiresAt !== undefined && row.expiresAt < Date.now()) return null;
  await ctx.db.patch(row._id, { lastUsedAt: Date.now() });
  return { tokenId: row._id, scopes: row.scopes };
}

// Throws with a generic message ("Service token not recognized") on any
// failure, so the auth surface never leaks which way it failed (revoked vs
// expired vs unknown). These tokens are intended for backend services with no
// user-facing recovery path. Verifies the required scope is present.
export async function requireServiceToken(
  ctx: MutationCtx,
  bearer: string,
  requiredScope: ServiceTokenScope,
): Promise<ResolvedServiceToken> {
  const resolved = await resolveServiceToken(ctx, bearer);
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (!resolved.scopes.includes(requiredScope)) {
    throwAppError('TOKEN_INVALID', { hint: `missing-scope:${requiredScope}` });
  }
  return resolved;
}

// Read-only variant for queries. Skips the lastUsedAt side-effect. v1 doesn't
// expose any query-shaped worker endpoints, but the helper is here so the
// lookup logic lives in one place if Phase 2 needs it.
export async function peekServiceToken(
  ctx: QueryCtx | MutationCtx,
  bearer: string,
): Promise<Doc<'serviceTokens'> | null> {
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
    const resolved = await resolveServiceToken(
      ctx,
      normalizeBearer(serviceToken),
    );
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    if (resolved.scopes.length === 0) {
      throwAppError('TOKEN_INVALID', { hint: 'no-scopes' });
    }
    return { ok: true as const, scopes: resolved.scopes };
  },
});
