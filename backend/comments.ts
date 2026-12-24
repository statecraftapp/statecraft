import { v } from '../server/runtime/values';
import { action, internalQuery } from './_generated/server';
import { internal } from './_generated/api';
import { auth } from './auth';
import { commentNotifyAllowed } from './rateLimits';
import type { Id } from './_generated/dataModel';
import { getLiveProject } from './lib/liveProject';

function truncate(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

/**
 * Called by the client after a comment is committed to the yjs doc.
 *
 * Comments live inside opaque yjs bytes, so the server can't observe them
 * on its own. The client passes the minimal metadata we need to decide
 * recipients and build the email body. threadParticipantUserIds is
 * untrusted, so we filter it through the workspace-membership check and it
 * cannot be used to email arbitrary users.
 */
export const notifyComment = action({
  args: {
    projectId: v.id('projects'),
    commentText: v.string(),
    parentId: v.optional(v.string()),
    snapshotId: v.union(v.string(), v.null()),
    // User IDs (Backend `users` IDs) of everyone who has a comment in the
    // thread the client just added to, excluding the current author.
    // Empty for root comments.
    threadParticipantUserIds: v.array(v.id('users')),
  },
  handler: async (ctx, args) => {
    const authorUserId = await auth.getUserId(ctx);
    if (!authorUserId) return;
    // The comment is already saved in the yjs doc. Over the limit, skip the
    // email and in-app notifications without an error.
    if (!(await commentNotifyAllowed(ctx, authorUserId))) return;

    const recipients = await ctx.runQuery(internal.comments._resolveRecipients, {
      projectId: args.projectId,
      authorUserId,
      isReply: !!args.parentId,
      threadParticipantUserIds: args.threadParticipantUserIds,
    });

    const isReply = !!args.parentId;
    await Promise.all(
      recipients.map((recipientUserId: Id<'users'>) =>
        ctx.scheduler.runAfter(0, internal.email.sendCommentEmail, {
          recipientUserId,
          projectId: args.projectId,
          authorUserId,
          commentText: args.commentText,
          isReply,
          snapshotId: args.snapshotId,
        }),
      ),
    );

    if (recipients.length > 0) {
      const context = await ctx.runQuery(internal.comments._notificationContext, {
        projectId: args.projectId,
        authorUserId,
      });
      if (context) {
        const href = args.snapshotId
          ? `/w/${context.workspaceId}/p/${args.projectId}/s/${args.snapshotId}`
          : `/w/${context.workspaceId}/p/${args.projectId}`;
        const action = isReply ? 'replied on' : 'commented on';
        const rows = recipients.map((recipientUserId: Id<'users'>) => ({
          userId: recipientUserId,
          kind: (isReply ? 'reply' : 'comment') as 'reply' | 'comment',
          title: `${context.authorLabel} ${action} ${context.projectName}`,
          body: truncate(args.commentText),
          href,
        }));
        await ctx.runMutation(internal.notifications._insertMany, { rows });
      }
    }
  },
});

export const _notificationContext = internalQuery({
  args: {
    projectId: v.id('projects'),
    authorUserId: v.id('users'),
  },
  handler: async (ctx, { projectId, authorUserId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return null;
    const author = await ctx.db.get(authorUserId);
    return {
      workspaceId: project.workspaceId,
      projectName: project.name,
      authorLabel: author?.name || author?.email || 'Someone',
    };
  },
});

export const _resolveRecipients = internalQuery({
  args: {
    projectId: v.id('projects'),
    authorUserId: v.id('users'),
    isReply: v.boolean(),
    threadParticipantUserIds: v.array(v.id('users')),
  },
  handler: async (ctx, { projectId, authorUserId, isReply, threadParticipantUserIds }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return [];

    // All workspace members who can receive comment emails (owners + editors).
    // Viewers are excluded from default notifications. We filter by role here
    // and rely on the email-send path to check per-user prefs.
    const memberships = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', project.workspaceId))
      .collect();
    const memberIds = new Set(
      memberships
        .filter((m) => m.role === 'owner' || m.role === 'editor')
        .map((m) => m.userId),
    );

    let recipientIds: Set<Id<'users'>>;
    if (isReply) {
      // Replies go only to thread participants (author of the root comment +
      // every previous replier), minus the current author. Then intersected
      // with current workspace membership so an ex-member who once commented
      // doesn't keep receiving mail.
      recipientIds = new Set(
        threadParticipantUserIds.filter(
          (id) => id !== authorUserId && memberIds.has(id),
        ),
      );
    } else {
      // Root comments go to the whole workspace (owners + editors) minus the
      // author.
      recipientIds = new Set(
        Array.from(memberIds).filter((id) => id !== authorUserId),
      );
    }

    return Array.from(recipientIds);
  },
});
