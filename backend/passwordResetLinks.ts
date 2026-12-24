// Reset links: how someone gets back into a password account on a team
// server that cannot send email. A server admin makes a link on the Server
// setup page and sends it to the person. Opening it lets them choose a new
// password, which the admin never sees. Whoever holds the link can use it,
// so an admin cannot make one for another server admin.
//
// A link works once and for 24 hours. Making a new one replaces the old one.
// Only a hash of the token is stored, so a copy of the database cannot be
// used to reset anyone's password.
import { v } from '../server/runtime/values';
import { invalidateSessions, modifyAccountCredentials } from '../server/auth/index';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { action, internalMutation, internalQuery, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { throwAppError } from './lib/appErrors';
import { sha256Hex } from './lib/folderRelay';

const LIFETIME_MS = 24 * 60 * 60 * 1000;

async function passwordAccountEmail(ctx: QueryCtx, userId: Id<'users'>): Promise<string | null> {
  const account = await ctx.db
    .query('authAccounts')
    .withIndex('userIdAndProvider', (q) => q.eq('userId', userId).eq('provider', 'password'))
    .unique();
  return account?.providerAccountId ?? null;
}

async function findLink(ctx: QueryCtx, token: string) {
  const tokenHash = await sha256Hex(token);
  const found = await ctx.db
    .query('passwordResetLinks')
    .withIndex('by_token_hash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!found || found.expiresAt < Date.now()) return null;
  return found;
}

/**
 * Makes a reset link for a password account and returns its token. The caller
 * checks that an admin asked (see `serverPeople.createResetLink`).
 */
export async function createResetLink(
  ctx: MutationCtx,
  userId: Id<'users'>,
  adminId: Id<'users'>,
): Promise<string> {
  if (!(await passwordAccountEmail(ctx, userId))) {
    throwAppError('VALIDATION', { message: 'This person signs in with GitHub or Google, so has no password.' });
  }
  const old = await ctx.db
    .query('passwordResetLinks')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const row of old) await ctx.db.delete(row._id);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await ctx.db.insert('passwordResetLinks', {
    userId,
    tokenHash: await sha256Hex(token),
    expiresAt: Date.now() + LIFETIME_MS,
    createdBy: adminId,
  });
  return token;
}

/** What the reset page shows: whose password it is for. Null if the link is used, replaced or expired. */
export const lookup = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const link = await findLink(ctx, token);
    if (!link) return null;
    const user = await ctx.db.get(link.userId);
    const email = await passwordAccountEmail(ctx, link.userId);
    if (!user || !email) return null;
    return { email, name: user.name ?? null };
  },
});

export const _forRedeem = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const link = await findLink(ctx, token);
    if (!link) return null;
    const email = await passwordAccountEmail(ctx, link.userId);
    return email ? { linkId: link._id, userId: link.userId, email } : null;
  },
});

export const _spend = internalMutation({
  args: { linkId: v.id('passwordResetLinks') },
  handler: async (ctx, { linkId }) => {
    if (!(await ctx.db.get(linkId))) {
      throwAppError('PRECONDITION', { message: 'This link has expired or has already been used. Ask for a new one.' });
    }
    await ctx.db.delete(linkId);
  },
});

/**
 * Sets the new password, signs the person out of every other session and
 * spends the link. Returns the email address, so the page can sign them in.
 */
export const redeem = action({
  args: { token: v.string(), newPassword: v.string() },
  handler: async (ctx, { token, newPassword }): Promise<string> => {
    if (newPassword.length < 8) {
      throwAppError('VALIDATION', { message: 'Your new password must be at least 8 characters.' });
    }
    const found = await ctx.runQuery(internal.passwordResetLinks._forRedeem, { token });
    if (!found) {
      throwAppError('PRECONDITION', { message: 'This link has expired or has already been used. Ask for a new one.' });
    }
    // Spend the link first, so two people opening it at once cannot both
    // set a password. `_spend` fails if the link is already gone.
    await ctx.runMutation(internal.passwordResetLinks._spend, { linkId: found.linkId });
    await modifyAccountCredentials(ctx, { provider: 'password', account: { id: found.email, secret: newPassword } });
    await invalidateSessions(ctx, { userId: found.userId });
    return found.email;
  },
});
