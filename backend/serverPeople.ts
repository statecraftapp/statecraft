// The People section of the Server setup page: every account on a team
// server, for its admins. An admin can delete an account, or make a reset
// link when the server cannot send reset emails (backend/passwordResetLinks.ts).
import { v } from '../server/runtime/values';
import type { Id } from './_generated/dataModel';
import { mutation, query, type QueryCtx } from './_generated/server';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import { adminEmails, isServerAdmin, serverOwnerId } from './lib/serverAdmin';
import { deleteUserAndData, sharedWorkspacesOwnedAlone } from './users';
import { createResetLink as makeResetLink } from './passwordResetLinks';

async function adminId(ctx: QueryCtx): Promise<Id<'users'> | null> {
  const userId = await auth.getUserId(ctx);
  if (!userId || !(await isServerAdmin(ctx, userId))) return null;
  return userId;
}

async function requireAdmin(ctx: QueryCtx): Promise<Id<'users'>> {
  const userId = await adminId(ctx);
  if (!userId) throwAppError('FORBIDDEN_ROLE', { message: 'Only server admins can do this.' });
  return userId;
}

async function sharedWorkspaceOwnedAlone(ctx: QueryCtx, userId: Id<'users'>) {
  return (await sharedWorkspacesOwnedAlone(ctx, userId))[0] ?? null;
}

export const list = query({
  args: {},
  handler: async (ctx) => {
    const me = await adminId(ctx);
    if (!me) return null;
    const owner = await serverOwnerId(ctx);
    const listed = adminEmails();
    const users = await ctx.db.query('users').order('asc').collect();
    return await Promise.all(
      users.map(async (u) => {
        const accounts = await ctx.db
          .query('authAccounts')
          .withIndex('userIdAndProvider', (q) => q.eq('userId', u._id))
          .collect();
        const memberships = await ctx.db
          .query('workspaceMembers')
          .withIndex('by_user', (q) => q.eq('userId', u._id))
          .collect();
        const workspaces = await Promise.all(
          memberships.map(async (m) => ({ name: (await ctx.db.get(m.workspaceId))?.name ?? 'Unknown', role: m.role })),
        );
        const email = u.email?.trim().toLowerCase();
        const isAdmin =
          u._id === owner || Boolean(email && u.emailVerificationTime !== undefined && listed.includes(email));
        const blocking = await sharedWorkspaceOwnedAlone(ctx, u._id);
        // A workspace deleted along with this person: one they own with no
        // other members. (One they own alone with other members blocks the
        // deletion, see sharedWorkspaceOwnedAlone.)
        const deletedWithThem: string[] = [];
        for (const m of memberships) {
          if (m.role !== 'owner') continue;
          const others = await ctx.db
            .query('workspaceMembers')
            .withIndex('by_workspace', (q) => q.eq('workspaceId', m.workspaceId))
            .collect();
          if (others.every((o) => o.userId === u._id)) {
            deletedWithThem.push((await ctx.db.get(m.workspaceId))?.name ?? 'Unknown');
          }
        }
        let cannotDelete: string | null = null;
        if (u._id === me) cannotDelete = 'You can delete your own account in Profile.';
        else if (u._id === owner) cannotDelete = 'This is the server owner. They must hand over ownership first.';
        else if (blocking) cannotDelete = `Only owner of ${blocking.name}. Make someone else an owner first.`;
        return {
          _id: u._id,
          name: u.name ?? null,
          email: u.email ?? null,
          createdAt: u._creationTime,
          signInMethods: accounts.map((a) => a.provider).filter((p) => p !== 'local-user'),
          workspaces,
          isAdmin,
          isOwner: u._id === owner,
          isYou: u._id === me,
          cannotDelete,
          deletedWithThem,
        };
      }),
    );
  },
});

export const deleteAccount = mutation({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => {
    const me = await requireAdmin(ctx);
    if (userId === me) throwAppError('VALIDATION', { message: 'Delete your own account in Profile.' });
    if (userId === (await serverOwnerId(ctx))) {
      throwAppError('VALIDATION', { message: 'The server owner cannot be deleted. They must hand over ownership first.' });
    }
    const user = await ctx.db.get(userId);
    if (!user) throwAppError('NOT_FOUND', { resource: 'user' });
    const blocking = await sharedWorkspaceOwnedAlone(ctx, userId);
    if (blocking) {
      throwAppError('PRECONDITION', {
        message: `${user.name || user.email} is the only owner of ${blocking.name}. Make someone else an owner first.`,
      });
    }
    await deleteUserAndData(ctx, user);
  },
});

/** Makes a one-time link for someone to choose a new password. Returns the token. */
export const createResetLink = mutation({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }): Promise<string> => {
    const me = await requireAdmin(ctx);
    if (userId === me) throwAppError('VALIDATION', { message: 'Change your own password in Profile.' });
    // Whoever makes the link can open it, so a link for another admin would
    // let one admin sign in as the other.
    if (await isServerAdmin(ctx, userId)) {
      throwAppError('VALIDATION', { message: 'You cannot make a reset link for another server admin.' });
    }
    return await makeResetLink(ctx, userId, me);
  },
});

/**
 * Makes someone else the server owner. Only the owner can do this. The old
 * owner stays an admin only if ADMIN_EMAILS lists their proved address.
 */
export const handOverOwnership = mutation({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => {
    const me = await auth.getUserId(ctx);
    if (!me || me !== (await serverOwnerId(ctx))) {
      throwAppError('FORBIDDEN_ROLE', { message: 'Only the server owner can hand over ownership.' });
    }
    if (userId === me) throwAppError('VALIDATION', { message: 'You are already the server owner.' });
    if (!(await ctx.db.get(userId))) throwAppError('NOT_FOUND', { resource: 'user' });
    const row = await ctx.db.query('serverSetup').first();
    if (row) await ctx.db.patch(row._id, { ownerId: userId });
    else await ctx.db.insert('serverSetup', { ownerId: userId });
  },
});
