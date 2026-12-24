import { v } from '../server/runtime/values';
import { internalMutation, mutation, query } from './_generated/server';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';

const LIST_LIMIT = 20;

export const listRecent = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    return ctx.db
      .query('notifications')
      .withIndex('by_user_created', (q) => q.eq('userId', userId))
      .order('desc')
      .take(LIST_LIMIT);
  },
});

export const unreadCount = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return 0;
    const rows = await ctx.db
      .query('notifications')
      .withIndex('by_user_read', (q) => q.eq('userId', userId).eq('read', false))
      .collect();
    return rows.length;
  },
});

export const markRead = mutation({
  args: { id: v.id('notifications') },
  handler: async (ctx, { id }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const row = await ctx.db.get(id);
    if (!row || row.userId !== userId) return;
    if (row.read) return;
    await ctx.db.patch(id, { read: true, readAt: Date.now() });
  },
});

export const markAllRead = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const unread = await ctx.db
      .query('notifications')
      .withIndex('by_user_read', (q) => q.eq('userId', userId).eq('read', false))
      .collect();
    const now = Date.now();
    for (const row of unread) {
      await ctx.db.patch(row._id, { read: true, readAt: now });
    }
  },
});

export const _insertMany = internalMutation({
  args: {
    rows: v.array(
      v.object({
        userId: v.id('users'),
        // Must stay in lockstep with `notifications.kind` in schema.ts. This
        // validator is the narrower of the two, so a literal present there but
        // missing here is a runtime rejection rather than a type error.
        kind: v.union(
          v.literal('comment'),
          v.literal('reply'),
          v.literal('invite'),
          v.literal('run'),
          v.literal('upgrade'),
          v.literal('oldSync'),
          v.literal('trash'),
        ),
        title: v.string(),
        body: v.string(),
        href: v.string(),
      }),
    ),
  },
  handler: async (ctx, { rows }) => {
    for (const row of rows) {
      await ctx.db.insert('notifications', { ...row, read: false });
    }
  },
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Tell the signed-in person that sync on one of their computers was refused
 * because it is too old. The old app cannot show this itself. Old sync asks
 * again every few seconds, so send at most 1 unread notice, and at most 1 a day.
 */
export const oldSyncRefused = internalMutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return;
    const last = await ctx.db
      .query('notifications')
      .withIndex('by_user_created', (q) => q.eq('userId', userId))
      .order('desc')
      .filter((q) => q.eq(q.field('kind'), 'oldSync'))
      .first();
    if (last && (!last.read || Date.now() - last._creationTime < DAY_MS)) return;
    await ctx.db.insert('notifications', {
      userId,
      kind: 'oldSync',
      title: 'Syncing is paused on a computer that uses an older version of Statecraft',
      body: 'Your files have not been changed. Update Statecraft on that computer.',
      href: 'https://github.com/statecraftapp/statecraft/releases/latest',
      read: false,
    });
  },
});
