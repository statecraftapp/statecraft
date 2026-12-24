// Password accounts made while a server has no email.
//
// With email set up, a password account must enter a code sent to its
// address before it can sign in. Without email there is no code, so the
// account works straight away. If the admin sets up email later, every one of
// those accounts would be asked for a code at its next sign-in, and if the new
// email settings were wrong, nobody could sign in, the admin included.
//
// So a password account made while email is off is marked as not needing a
// code. The mark is the `emailVerified` field on its `authAccounts` row, which
// only the password sign-in reads. It does not mark the address as proved:
// `users.emailVerificationTime` stays unset, so ADMIN_EMAILS and account
// linking still treat the address as unproved.
//
// It also holds changing your own password, from Account > Profile.
import { v } from '../server/runtime/values';
import { invalidateSessions, modifyAccountCredentials, retrieveAccount } from '../server/auth/index';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery } from './_generated/server';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import type { Doc } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { emailConfigured } from './lib/signInConfig';

async function exempt(ctx: MutationCtx, account: Doc<'authAccounts'>) {
  if (account.provider !== 'password' || account.emailVerified) return false;
  await ctx.db.patch(account._id, { emailVerified: account.providerAccountId });
  return true;
}

/** Marks one account, just after its sign-up. Scheduled from backend/auth.ts. */
export const exemptNewAccount = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    if (emailConfigured()) return;
    const normalized = email.trim().toLowerCase();
    const account = await ctx.db
      .query('authAccounts')
      .withIndex('providerAndAccountId', (q) => q.eq('provider', 'password').eq('providerAccountId', normalized))
      .unique();
    if (account) await exempt(ctx, account);
  },
});

/**
 * Marks every password account, while email is off. The launcher calls this
 * at each start, which covers accounts made before this rule existed.
 */
export const exemptAllWhileEmailOff = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (emailConfigured()) return 0;
    let marked = 0;
    for await (const account of ctx.db.query('authAccounts')) {
      if (await exempt(ctx, account)) marked += 1;
    }
    return marked;
  },
});

export const _myPasswordAccount = internalQuery({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return null;
    const sessionId = await auth.getSessionId(ctx);
    const account = await ctx.db
      .query('authAccounts')
      .withIndex('userIdAndProvider', (q) => q.eq('userId', userId).eq('provider', 'password'))
      .unique();
    return account ? { userId, sessionId, email: account.providerAccountId } : null;
  },
});

/** Changes the signed-in person's password, after checking the current one. */
export const changePassword = action({
  args: { currentPassword: v.string(), newPassword: v.string() },
  handler: async (ctx, { currentPassword, newPassword }) => {
    const mine = await ctx.runQuery(internal.passwordAccounts._myPasswordAccount, {});
    if (!mine) throwAppError('VALIDATION', { message: 'Your account does not use a password.' });
    if (newPassword.length < 8) {
      throwAppError('VALIDATION', { message: 'Your new password must be at least 8 characters.' });
    }
    try {
      await retrieveAccount(ctx, { provider: 'password', account: { id: mine.email, secret: currentPassword } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/TooManyFailedAttempts/.test(msg)) {
        throwAppError('RATE_LIMIT', { message: 'Too many failed password attempts. Try again later.' });
      }
      throwAppError('VALIDATION', { message: 'Your current password is incorrect.' });
    }
    await modifyAccountCredentials(ctx, { provider: 'password', account: { id: mine.email, secret: newPassword } });
    await invalidateSessions(ctx, {
      userId: mine.userId,
      ...(mine.sessionId ? { except: [mine.sessionId] } : {}),
    });
  },
});
