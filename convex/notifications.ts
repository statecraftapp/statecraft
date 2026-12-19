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
