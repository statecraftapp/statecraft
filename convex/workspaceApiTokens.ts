import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { requireMembership } from './workspaces';
import { throwAppError } from './lib/appErrors';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';

const TOKEN_PREFIX = 'sck_';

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

// `scopes` defaults to `['bundle:publish']` for back-compat with the
// pre-PR-review token-mint UI. New callers can opt in to `'pr-review:run'`
// (or both) by passing the array explicitly. A token with no scopes is
// useless, so the empty-array case is rejected.
export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    name: v.string(),
    scopes: v.optional(
      v.array(
        v.union(v.literal('bundle:publish'), v.literal('pr-review:run')),
      ),
    ),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, { workspaceId, name, scopes, expiresAt }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');
    const trimmed = name.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'token', hint: 'name-empty' });
    if (trimmed.length > 64) throwAppError('VALIDATION', { resource: 'token', hint: 'name-too-long' });
    const resolvedScopes = scopes ?? ['bundle:publish'];
    if (resolvedScopes.length === 0) {
      throwAppError('VALIDATION', { resource: 'token', hint: 'no-scopes' });
    }
    // De-dupe: the union validator catches unknown values but doesn't
    // prevent the caller from sending the same scope twice.
    const uniqueScopes = Array.from(new Set(resolvedScopes));

    const plaintext = newPlaintextToken();
    const tokenHash = await sha256Hex(plaintext);
    const tokenId = await ctx.db.insert('workspaceApiTokens', {
      workspaceId,
      createdBy: member.userId,
      name: trimmed,
      tokenHash,
      scopes: uniqueScopes,
      createdAt: Date.now(),
      expiresAt,
    });
    return { tokenId, token: plaintext };
  },
});

export const list = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId, 'editor');
    const rows = await ctx.db
      .query('workspaceApiTokens')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    return rows.map((r) => ({
      _id: r._id,
      name: r.name,
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt ?? null,
      expiresAt: r.expiresAt ?? null,
      revokedAt: r.revokedAt ?? null,
      scopes: r.scopes,
    }));
  },
});

export const revoke = mutation({
  args: { tokenId: v.id('workspaceApiTokens') },
  handler: async (ctx, { tokenId }) => {
    const row = await ctx.db.get(tokenId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'token' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.revokedAt !== undefined) return;
    await ctx.db.patch(tokenId, { revokedAt: Date.now() });
  },
});

export interface ResolvedToken {
  tokenId: Id<'workspaceApiTokens'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
}

// Resolves a plaintext bearer token to its (tokenId, workspaceId, userId).
// Returns null on any failure mode (unknown, revoked, expired), so callers
// surface a single "Token not recognized or revoked" message to avoid
// leaking which workspace a leaked token used to belong to.
//
// Side effect: patches `lastUsedAt = Date.now()` on success. Read-only callers
// (e.g. a future `whoami`) should add a non-mutating sibling instead.
export async function resolveBearerToken(
  ctx: MutationCtx,
  bearer: string,
): Promise<ResolvedToken | null> {
  if (!bearer.startsWith(TOKEN_PREFIX)) return null;
  const tokenHash = await sha256Hex(bearer);
  const row = await ctx.db
    .query('workspaceApiTokens')
    .withIndex('by_token_hash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!row) return null;
  if (row.revokedAt !== undefined) return null;
  if (row.expiresAt !== undefined && row.expiresAt < Date.now()) return null;
  await ctx.db.patch(row._id, { lastUsedAt: Date.now() });
  return {
    tokenId: row._id,
    workspaceId: row.workspaceId,
    userId: row.createdBy,
  };
}

// Read-only token resolver for queries that need to validate a bearer without
// the lastUsedAt side effect. v1 doesn't expose any query-shaped CI endpoints,
// but the helper is here so the lookup logic lives in one place.
export async function peekBearerToken(
  ctx: QueryCtx | MutationCtx,
  bearer: string,
): Promise<Doc<'workspaceApiTokens'> | null> {
  if (!bearer.startsWith(TOKEN_PREFIX)) return null;
  const tokenHash = await sha256Hex(bearer);
  const row = await ctx.db
    .query('workspaceApiTokens')
    .withIndex('by_token_hash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!row) return null;
  if (row.revokedAt !== undefined) return null;
  if (row.expiresAt !== undefined && row.expiresAt < Date.now()) return null;
  return row;
}

/**
 * Require a token that may publish `designSystemId`. Every function that takes
 * a publish token for a design system calls this, so a token made for one
 * build reaches only that build's design system. Leave `designSystemId` out
 * for a step that names none, such as getting upload addresses.
 */
export async function requirePublishToken(
  ctx: MutationCtx,
  bearer: string,
  designSystemId?: Id<'designSystems'>,
): Promise<ResolvedToken> {
  const resolved = await resolveBearerToken(ctx, bearer);
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
  const row = await ctx.db.get(resolved.tokenId);
  if (!row?.scopes?.includes('bundle:publish')) {
    throwAppError('TOKEN_INVALID', { hint: 'missing-scope:bundle:publish' });
  }
  if (designSystemId && row.boundDesignSystemId && row.boundDesignSystemId !== designSystemId) {
    throwAppError('TOKEN_INVALID', {
      hint: 'wrong-design-system',
      message: `Token is bound to design system ${row.boundDesignSystemId} — refusing to publish to ${designSystemId}`,
    });
  }
  return resolved;
}
