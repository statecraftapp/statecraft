type Template = { subject: string; html: string; text: string };

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shell(bodyHtml: string, unsubscribeUrl?: string): string {
  const footer = unsubscribeUrl
    ? `<p style="font-size:12px;color:#888;margin-top:32px;">You're receiving this because you're a member of a Statecraft workspace. <a href="${unsubscribeUrl}" style="color:#888;">Unsubscribe</a>.</p>`
    : '';
  return `<!doctype html>
<html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#fafafa;margin:0;padding:32px;">
<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #eee;border-radius:8px;padding:32px;">
${bodyHtml}
${footer}
</div></body></html>`;
}

export function inviteTemplate(params: {
  inviterName: string;
  workspaceName: string;
  role: 'editor' | 'viewer';
  acceptUrl: string;
}): Template {
  const { inviterName, workspaceName, role, acceptUrl } = params;
  const subject = `${inviterName} invited you to ${workspaceName} on Statecraft`;
  const html = shell(`
<h1 style="font-size:20px;margin:0 0 16px;">You've been invited to a workspace</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 16px;"><strong>${escapeHtml(inviterName)}</strong> invited you to join <strong>${escapeHtml(workspaceName)}</strong> on Statecraft as a ${role}.</p>
<p style="margin:24px 0;"><a href="${acceptUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:500;">Accept invite</a></p>
<p style="font-size:13px;color:#666;margin:0;">Or paste this link into your browser:<br><a href="${acceptUrl}" style="color:#666;word-break:break-all;">${acceptUrl}</a></p>
`);
  const text = `${inviterName} invited you to join ${workspaceName} on Statecraft as a ${role}.\n\nAccept the invite: ${acceptUrl}\n`;
  return { subject, html, text };
}

export function emailVerificationTemplate(params: {
  code: string;
  expiresInMinutes: number;
}): Template {
  const { code, expiresInMinutes } = params;
  const subject = `Verify your Statecraft email`;
  const html = shell(`
<h1 style="font-size:20px;margin:0 0 16px;">Verify your email</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 16px;">Welcome to Statecraft. Enter the code below to confirm your email address. It expires in ${expiresInMinutes} minutes.</p>
<p style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:28px;letter-spacing:6px;font-weight:600;background:#f4f4f5;border:1px solid #e5e5e5;border-radius:6px;padding:16px 20px;text-align:center;margin:24px 0;">${escapeHtml(code)}</p>
<p style="font-size:13px;color:#666;margin:0;">If you didn't sign up for Statecraft, you can ignore this email.</p>
`);
  const text = `Verify your Statecraft email\n\nEnter this code to confirm your email. It expires in ${expiresInMinutes} minutes.\n\n${code}\n\nIf you didn't sign up, you can ignore this email.\n`;
  return { subject, html, text };
}

export function passwordResetTemplate(params: {
  code: string;
  expiresInMinutes: number;
}): Template {
  const { code, expiresInMinutes } = params;
  const subject = `Your Statecraft password reset code`;
  const html = shell(`
<h1 style="font-size:20px;margin:0 0 16px;">Reset your password</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 16px;">Use the code below to set a new password for your Statecraft account. It expires in ${expiresInMinutes} minutes.</p>
<p style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:28px;letter-spacing:6px;font-weight:600;background:#f4f4f5;border:1px solid #e5e5e5;border-radius:6px;padding:16px 20px;text-align:center;margin:24px 0;">${escapeHtml(code)}</p>
<p style="font-size:13px;color:#666;margin:0;">If you didn't request this, you can ignore this email — your password won't change.</p>
`);
  const text = `Reset your Statecraft password\n\nUse this code to set a new password. It expires in ${expiresInMinutes} minutes.\n\n${code}\n\nIf you didn't request this, you can ignore this email.\n`;
  return { subject, html, text };
}

export function commentTemplate(params: {
  authorName: string;
  projectName: string;
  workspaceName: string;
  commentText: string;
  threadUrl: string;
  isReply: boolean;
  unsubscribeUrl: string;
}): Template {
  const { authorName, projectName, workspaceName, commentText, threadUrl, isReply, unsubscribeUrl } = params;
  const verb = isReply ? 'replied to a comment' : 'left a comment';
  const subject = isReply
    ? `${authorName} replied on ${projectName}`
    : `${authorName} commented on ${projectName}`;
  const html = shell(
    `
<h1 style="font-size:18px;margin:0 0 8px;">${escapeHtml(authorName)} ${verb} on ${escapeHtml(projectName)}</h1>
<p style="font-size:13px;color:#888;margin:0 0 16px;">${escapeHtml(workspaceName)}</p>
<blockquote style="margin:0 0 24px;padding:12px 16px;border-left:3px solid #ddd;background:#fafafa;font-size:15px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(commentText)}</blockquote>
<p style="margin:0;"><a href="${threadUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:500;">View ${isReply ? 'thread' : 'comment'}</a></p>
`,
    unsubscribeUrl,
  );
  const text = `${authorName} ${verb} on ${projectName} (${workspaceName}):\n\n${commentText}\n\nView: ${threadUrl}\n\nUnsubscribe: ${unsubscribeUrl}\n`;
  return { subject, html, text };
}

/**
 * A design-system import reached a state the user has to act on.
 *
 * There are two outcomes. `ready` is the agent finishing and handing the run
 * back; the run then sits there until someone publishes it, so this is the
 * one that unblocks work. `failed` is any terminal failure. Success-after-
 * publish deliberately sends nothing: the user pressed Publish themselves and
 * is looking at the result.
 */
export function runFinishedTemplate(params: {
  outcome: 'ready' | 'failed';
  runName: string;
  workspaceName: string;
  runUrl: string;
  errorMessage?: string;
  unsubscribeUrl: string;
}): Template {
  const { outcome, runName, workspaceName, runUrl, errorMessage, unsubscribeUrl } = params;
  const ready = outcome === 'ready';

  const subject = ready
    ? `${runName} is ready to publish`
    : `${runName} could not be imported`;
  const heading = ready
    ? `${runName} is ready to publish`
    : `${runName} could not be imported`;
  const lede = ready
    ? 'The agent finished reading your code and built the design system. Check what it found, then publish it to the workspace.'
    : 'The import stopped before it finished. Open the run to see what went wrong — you can correct it in plain English and try again.';

  const errorBlock = errorMessage
    ? `<blockquote style="margin:0 0 24px;padding:12px 16px;border-left:3px solid #ddd;background:#fafafa;font-size:13px;line-height:1.5;white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(errorMessage)}</blockquote>`
    : '';

  const html = shell(
    `
<h1 style="font-size:18px;margin:0 0 8px;">${escapeHtml(heading)}</h1>
<p style="font-size:13px;color:#888;margin:0 0 16px;">${escapeHtml(workspaceName)}</p>
<p style="font-size:15px;line-height:1.5;margin:0 0 24px;">${lede}</p>
${errorBlock}
<p style="margin:0;"><a href="${runUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:500;">${ready ? 'Review and publish' : 'Open the run'}</a></p>
`,
    unsubscribeUrl,
  );

  const text =
    `${heading} (${workspaceName})\n\n${lede}\n` +
    (errorMessage ? `\n${errorMessage}\n` : '') +
    `\nOpen: ${runUrl}\n\nUnsubscribe: ${unsubscribeUrl}\n`;

  return { subject, html, text };
}
