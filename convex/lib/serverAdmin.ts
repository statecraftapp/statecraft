// Who runs a team server. A server admin sees the Server setup page, the
// checklist of the server's settings, and its People section.
//
// A server admin is either:
//
// - the server owner. That is the first account made on the server, until the
//   owner hands ownership to someone else on the Server setup page. The owner
//   cannot delete their account while anyone else is on the server, so the
//   server always has one admin nobody can remove, and admin rights never pass
//   to someone by accident.
// - an account whose email is in ADMIN_EMAILS and has been proved, by an email
//   code or by signing in with GitHub or Google. Without that proof, anyone
//   could sign up with a listed address on a server without email.
//
// Local mode has one person and no server to run, so nobody is an admin there.
import type { Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { localSingleUserEnabled } from '../localUser';

export function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** The server owner: the account handed ownership, or else the first account. */
export async function serverOwnerId(ctx: QueryCtx): Promise<Id<'users'> | null> {
  const row = await ctx.db.query('serverSetup').first();
  if (row?.ownerId && (await ctx.db.get(row.ownerId))) return row.ownerId;
  const first = await ctx.db.query('users').order('asc').first();
  return first?._id ?? null;
}

export async function isServerAdmin(ctx: QueryCtx, userId: Id<'users'>): Promise<boolean> {
  if (localSingleUserEnabled()) return false;
  const user = await ctx.db.get(userId);
  if (!user) return false;
  const email = user.email?.trim().toLowerCase();
  if (email && user.emailVerificationTime !== undefined && adminEmails().includes(email)) return true;
  return (await serverOwnerId(ctx)) === userId;
}
