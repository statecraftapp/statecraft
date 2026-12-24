'use node';

// Sends one email over SMTP. Runs in Node, because the default Backend runtime
// cannot open a TCP connection. `sendMail` in email.ts calls this when the
// server has SMTP_URL set.
import { v } from '../server/runtime/values';
import nodemailer from 'nodemailer';
import { internalAction } from './_generated/server';
import { throwAppError } from './lib/appErrors';

export const send = internalAction({
  args: {
    from: v.string(),
    to: v.string(),
    subject: v.string(),
    html: v.string(),
    text: v.string(),
  },
  handler: async (_ctx, { from, to, subject, html, text }) => {
    const url = process.env.SMTP_URL;
    if (!url) throwAppError('PRECONDITION', { hint: 'email', message: 'SMTP_URL is not set.' });
    const transport = nodemailer.createTransport(url);
    try {
      await transport.sendMail({ from, to, subject, html, text, disableFileAccess: true, disableUrlAccess: true });
    } catch (err) {
      // The reason (refused, wrong password, unknown sender) is in the
      // message. Logged here because the caller only sees a generic error.
      console.error(`[email] SMTP send failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false as const };
    } finally {
      transport.close();
    }
    return { ok: true as const };
  },
});
