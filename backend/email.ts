import nodemailer from 'nodemailer';
import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { internalAction, internalQuery, type ActionCtx } from './_generated/server';
import { inviteTemplate, commentTemplate, runFinishedTemplate } from './emailTemplates';
import { throwAppError } from './lib/appErrors';
import { getRunOfKind } from './lib/runs';
import { getLiveProject } from './lib/liveProject';

function siteUrl(): string {
  const url = process.env.SITE_URL || process.env.APP_URL || process.env.BACKEND_SITE_URL;
  if (!url) throwAppError('PRECONDITION', { hint: 'site-url-missing' });
  return url.replace(/\/$/, '');
}

// Categories mirror the boolean columns on `emailPreferences` and the
// `/api/unsubscribe` route's own validator — all three have to agree, and only
// this one is type-checked.
function unsubscribeUrl(
  token: string,
  category: 'invites' | 'comments' | 'runs',
): string {
  return `${siteUrl()}/api/unsubscribe?token=${token}&category=${category}`;
}

type Sender = { email: string; name?: string };

// Accepts either "name@host" or `Display Name <name@host>` (RFC 5322 short form).
function parseFromAddress(raw: string): Sender {
  const match = raw.match(/^\s*(.+?)\s*<\s*(.+?)\s*>\s*$/);
  if (match) return { name: match[1].replace(/^"|"$/g, ''), email: match[2] };
  return { email: raw.trim() };
}

// The sending address: EMAIL_FROM, or MAILERSEND_FROM from older setups.
function fromAddress(): string | undefined {
  return process.env.EMAIL_FROM?.trim() || process.env.MAILERSEND_FROM?.trim() || undefined;
}

type MailParams = { to: string; subject: string; html: string; text: string };

// Sends through SMTP when SMTP_URL is set, otherwise through MailerSend.
// `emailConfigured()` in lib/signInConfig.ts decides whether email is on.
export async function sendMail(_ctx: Pick<ActionCtx, 'runAction'>, params: MailParams): Promise<void> {
  const fromRaw = fromAddress();
  const smtpUrl = process.env.SMTP_URL?.trim();
  const apiKey = process.env.MAILERSEND_API_KEY;
  if (!fromRaw || (!smtpUrl && !apiKey)) {
    console.warn('[email] Email is not set up (EMAIL_FROM and SMTP_URL or MAILERSEND_API_KEY). Skipping send.');
    return;
  }
  if (smtpUrl) {
    const transport = nodemailer.createTransport(smtpUrl);
    try {
      await transport.sendMail({
        from: fromRaw,
        ...params,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    } catch (err) {
      console.error(`[email] SMTP send failed: ${err instanceof Error ? err.message : String(err)}`);
      throwAppError('EXTERNAL_SERVICE', { hint: 'email', message: 'SMTP send failed. The server log has the reason.' });
    } finally {
      transport.close();
    }
    return;
  }
  const from = parseFromAddress(fromRaw);
  const res = await fetch('https://api.mailersend.com/v1/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: JSON.stringify({
      from,
      to: [{ email: params.to }],
      subject: params.subject,
      html: params.html,
      text: params.text,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`[email] MailerSend send failed: ${res.status} ${res.statusText} ${body}`);
    throwAppError('EXTERNAL_SERVICE', {
      hint: 'email',
      message: `MailerSend send failed: ${res.status} ${res.statusText} ${body}`,
    });
  }
}

export const _loadInvitePayload = internalQuery({
  args: { inviteId: v.id('workspaceInvites') },
  handler: async (ctx, { inviteId }) => {
    const invite = await ctx.db.get(inviteId);
    if (!invite) return null;
    const workspace = await ctx.db.get(invite.workspaceId);
    const inviter = await ctx.db.get(invite.invitedBy);
    return {
      email: invite.email,
      token: invite.token,
      role: invite.role,
      workspaceName: workspace?.name ?? 'a workspace',
      inviterName: inviter?.name || inviter?.email || 'Someone',
    };
  },
});

export const sendInviteEmail = internalAction({
  args: { inviteId: v.id('workspaceInvites') },
  handler: async (ctx, { inviteId }) => {
    const payload = await ctx.runQuery(internal.email._loadInvitePayload, { inviteId });
    if (!payload) return;
    const acceptUrl = `${siteUrl()}/invite/${payload.token}`;
    const { subject, html, text } = inviteTemplate({
      inviterName: payload.inviterName,
      workspaceName: payload.workspaceName,
      role: payload.role,
      acceptUrl,
    });
    await sendMail(ctx, { to: payload.email, subject, html, text });
  },
});

export const _loadCommentPayload = internalQuery({
  args: {
    recipientUserId: v.id('users'),
    projectId: v.id('projects'),
    authorUserId: v.id('users'),
  },
  handler: async (ctx, { recipientUserId, projectId, authorUserId }) => {
    const recipient = await ctx.db.get(recipientUserId);
    if (!recipient?.email) return null;

    const prefs = await ctx.db
      .query('emailPreferences')
      .withIndex('by_user', (q) => q.eq('userId', recipientUserId))
      .unique();
    if (prefs && !prefs.commentNotifications) return null;

    const project = await getLiveProject(ctx, projectId);
    if (!project) return null;
    const workspace = await ctx.db.get(project.workspaceId);
    const author = await ctx.db.get(authorUserId);

    return {
      recipientEmail: recipient.email,
      projectName: project.name,
      projectSlug: project.slug,
      workspaceId: project.workspaceId,
      workspaceName: workspace?.name ?? 'Workspace',
      authorName: author?.name || author?.email || 'Someone',
      unsubscribeToken: prefs?.unsubscribeToken ?? null,
    };
  },
});

export const sendCommentEmail = internalAction({
  args: {
    recipientUserId: v.id('users'),
    projectId: v.id('projects'),
    authorUserId: v.id('users'),
    commentText: v.string(),
    isReply: v.boolean(),
    snapshotId: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const payload = await ctx.runQuery(internal.email._loadCommentPayload, {
      recipientUserId: args.recipientUserId,
      projectId: args.projectId,
      authorUserId: args.authorUserId,
    });
    if (!payload) return;

    let token = payload.unsubscribeToken;
    if (!token) {
      token = await ctx.runMutation(internal.users.ensurePreferencesInternal, {
        userId: args.recipientUserId,
      });
    }

    const projectUrl = `${siteUrl()}/w/${payload.workspaceId}/p/${args.projectId}`;
    const threadUrl = args.snapshotId
      ? `${projectUrl}/s/${args.snapshotId}`
      : projectUrl;

    const { subject, html, text } = commentTemplate({
      authorName: payload.authorName,
      projectName: payload.projectName,
      workspaceName: payload.workspaceName,
      commentText: args.commentText,
      threadUrl,
      isReply: args.isReply,
      unsubscribeUrl: unsubscribeUrl(token, 'comments'),
    });

    await sendMail(ctx, { to: payload.recipientEmail, subject, html, text });
  },
});

// ---------------------------------------------------------------------------
// Agent-run outcomes
//
// Modelled on the comment path rather than the invite one: the preference check
// lives in the payload query and expresses "don't send" as `null`, so the action
// has exactly one early return covering both "no address" and "opted out".
// (`_loadInvitePayload` never reads `workspaceInvites`, a pre-existing
// inconsistency that should not be copied.)
// ---------------------------------------------------------------------------

export const _loadRunNotifyPayload = internalQuery({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const run = await getRunOfKind(ctx, runId, 'dsImport');
    if (!run) return null;

    const recipient = await ctx.db.get(run.userId);
    if (!recipient?.email) return null;

    const prefs = await ctx.db
      .query('emailPreferences')
      .withIndex('by_user', (q) => q.eq('userId', run.userId))
      .unique();
    // Absent row and absent column both mean "not opted out": the toggle
    // defaults on, and every row predating this feature has no column.
    if (prefs && prefs.runNotifications === false) return null;

    const workspace = await ctx.db.get(run.workspaceId);

    return {
      recipientUserId: run.userId,
      recipientEmail: recipient.email,
      workspaceId: run.workspaceId,
      workspaceName: workspace?.name ?? 'Workspace',
      unsubscribeToken: prefs?.unsubscribeToken ?? null,
    };
  },
});

export const sendRunFinishedEmail = internalAction({
  args: {
    runId: v.id('runs'),
    outcome: v.union(v.literal('ready'), v.literal('failed')),
    runName: v.string(),
    errorMessage: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const payload = await ctx.runQuery(internal.email._loadRunNotifyPayload, {
      runId: args.runId,
    });
    if (!payload) return;

    let token = payload.unsubscribeToken;
    if (!token) {
      token = await ctx.runMutation(internal.users.ensurePreferencesInternal, {
        userId: payload.recipientUserId,
      });
    }

    const { subject, html, text } = runFinishedTemplate({
      outcome: args.outcome,
      runName: args.runName,
      workspaceName: payload.workspaceName,
      // Absolute, unlike the in-app notification's href, because this link is
      // opened outside the SPA.
      runUrl: `${siteUrl()}/w/${payload.workspaceId}/design-system-import/${args.runId}`,
      errorMessage: args.errorMessage,
      unsubscribeUrl: unsubscribeUrl(token, 'runs'),
    });

    await sendMail(ctx, { to: payload.recipientEmail, subject, html, text });
  },
});
