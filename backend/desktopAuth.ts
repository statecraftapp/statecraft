import { v } from '../server/runtime/values';
import { internalMutation, mutation } from './_generated/server';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';

// 2 minutes: enough for the browser → deep-link round-trip, short enough
// that a lost ticket is forgotten before an attacker can exploit it.
const TICKET_TTL_MS = 120 * 1000;

function randomTicketId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Base64Url(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return base64UrlEncode(new Uint8Array(buf));
}

/**
 * Mint a ticket on behalf of the currently signed-in browser user. The page
 * at `/auth/desktop` calls this after the user clicks "Authorize", passing
 * the `challenge = sha256(codeVerifier)` sent by the desktop through the
 * browser-opener URL. Returns the `ticketId` that the page then embeds in
 * the `statecraft://auth-callback` redirect.
 */
export const mintTicket = mutation({
  args: { challenge: v.string() },
  handler: async (ctx, { challenge }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    // A caller-supplied `challenge` that's empty would let the desktop skip
    // verifier proof. Reject obviously-malformed values rather than relying
    // on the redeem path alone to notice.
    if (challenge.length < 20) throwAppError('VALIDATION', { resource: 'desktop-ticket', hint: 'challenge-too-short' });

    const ticketId = randomTicketId();
    await ctx.db.insert('desktopAuthTickets', {
      ticketId,
      challenge,
      userId,
      expiresAt: Date.now() + TICKET_TTL_MS,
    });
    return { ticketId };
  },
});

/**
 * Internal: validate a ticket + codeVerifier pair and, on success, mark the
 * ticket consumed and return the bound `userId`. Called from the
 * `desktop-ticket` BackendCredentials provider's `authorize` function, which
 * runs in an action context — doing the check + consume in a single
 * mutation keeps it atomic against double-redeem.
 */
export const consumeTicket = internalMutation({
  args: { ticketId: v.string(), codeVerifier: v.string() },
  handler: async (ctx, { ticketId, codeVerifier }) => {
    const row = await ctx.db
      .query('desktopAuthTickets')
      .withIndex('by_ticket', (q) => q.eq('ticketId', ticketId))
      .unique();
    if (!row) throwAppError('NOT_FOUND', { resource: 'desktop-ticket' });
    if (row.consumedAt !== undefined) throwAppError('CONFLICT', { resource: 'desktop-ticket', hint: 'already-used' });
    if (row.expiresAt < Date.now()) throwAppError('CONFLICT', { resource: 'desktop-ticket', hint: 'expired' });

    const expected = await sha256Base64Url(codeVerifier);
    if (expected !== row.challenge) throwAppError('VALIDATION', { resource: 'desktop-ticket', hint: 'invalid-verifier' });

    await ctx.db.patch(row._id, { consumedAt: Date.now() });
    return { userId: row.userId };
  },
});

/**
 * Sweep consumed and expired tickets. Backend doesn't auto-GC table rows;
 * without this the table grows unboundedly. Scheduled from the same cron
 * setup as other housekeeping, or invoked ad-hoc during tests.
 */
export const sweepExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now();
    const rows = await ctx.db
      .query('desktopAuthTickets')
      .withIndex('by_expires_at', (q) => q.lt('expiresAt', cutoff))
      .take(500);
    for (const row of rows) await ctx.db.delete(row._id);
    return rows.length;
  },
});
