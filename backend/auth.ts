import { backendAuth } from '../server/auth/index';
import { Password } from '../server/auth/index';
import { Email } from '../server/auth/index';
import { BackendCredentials } from '../server/auth/index';
import { GitHub } from '../server/auth/index';
import { Google } from '../server/auth/index';
import type { GenericMutationCtx } from '../server/runtime/server';
import type { DataModel, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { sendMail } from './email';
import type { ActionCtx } from './_generated/server';
import { localSignInSecretMatches, localSingleUserEnabled } from './localUser';
import { throwAppError } from './lib/appErrors';
import { emailConfigured, signUpListMatches } from './lib/signInConfig';
import {
  emailVerificationTemplate,
  passwordResetTemplate,
} from './emailTemplates';

// Sign-in OAuth needs only the user's identity. Repo access is granted
// separately via the GitHub App install flow (see `backend/githubApp.ts` and
// the editor's Account → GitHub access section).
const SIGN_IN_GITHUB_SCOPES = ['read:user', 'user:email'] as const;

const RESET_CODE_TTL_SECONDS = 15 * 60;
const VERIFY_CODE_TTL_SECONDS = 15 * 60;
const CODE_LENGTH = 8;

// Numeric OTP. Both flows (reset + email verification) require the account
// email alongside the code, so a short code is secure enough: Backend Auth
// rate-limits failed attempts to 10/hour by default.
async function generateNumericCode(): Promise<string> {
  const digits: string[] = [];
  const buf = new Uint8Array(16);
  while (digits.length < CODE_LENGTH) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      // Reject >= 250 so 0..249 maps onto 0..9 with exact 25/250 uniformity (zero modulo bias).
      if (b < 250) {
        digits.push((b % 10).toString());
        if (digits.length === CODE_LENGTH) break;
      }
    }
  }
  return digits.join('');
}

// server/auth passes the action context as a second argument that its
// own types leave out.
function authActionCtx(ctx: unknown): Pick<ActionCtx, 'runAction'> {
  if (!ctx || typeof (ctx as ActionCtx).runAction !== 'function') {
    throwAppError('INTERNAL', { message: 'Sign-in email sent without an action context.' });
  }
  return ctx as ActionCtx;
}

const PasswordResetEmail = Email({
  id: 'password-reset',
  maxAge: RESET_CODE_TTL_SECONDS,
  generateVerificationToken: generateNumericCode,
  async sendVerificationRequest({ identifier: email, token }, ctx?: unknown) {
    const { subject, html, text } = passwordResetTemplate({
      code: token,
      expiresInMinutes: Math.round(RESET_CODE_TTL_SECONDS / 60),
    });
    await sendMail(authActionCtx(ctx), { to: email, subject, html, text });
  },
});

const EmailVerification = Email({
  id: 'email-verification',
  maxAge: VERIFY_CODE_TTL_SECONDS,
  generateVerificationToken: generateNumericCode,
  async sendVerificationRequest({ identifier: email, token }, ctx?: unknown) {
    const { subject, html, text } = emailVerificationTemplate({
      code: token,
      expiresInMinutes: Math.round(VERIFY_CODE_TTL_SECONDS / 60),
    });
    await sendMail(authActionCtx(ctx), { to: email, subject, html, text });
  },
});

// Custom provider that lets the desktop tray exchange a PKCE-style
// (ticketId, codeVerifier) pair for a fresh session. The ticket is minted by
// `desktopAuth.mintTicket` after the user confirms the handoff in the
// browser; the tray proves possession by supplying the `codeVerifier` whose
// sha256 matches the stored `challenge`. Returning `{ userId }` hands the
// rest of the session lifecycle (row insert, JWT, refresh token) off to
// `server/auth`'s own machinery, so none of it is reimplemented here.
const DesktopTicket = BackendCredentials({
  id: 'desktop-ticket',
  authorize: async (credentials, ctx) => {
    const ticketId = credentials.ticketId;
    const codeVerifier = credentials.codeVerifier;
    if (typeof ticketId !== 'string' || typeof codeVerifier !== 'string') {
      // server/auth provider — keep a plain Error so its own
      // InvalidSecret/etc. classification path runs unchanged.
      // eslint-disable-next-line no-restricted-syntax
      throw new Error('Missing ticket credentials');
    }
    const { userId } = await ctx.runMutation(
      internal.desktopAuth.consumeTicket,
      { ticketId, codeVerifier },
    );
    return { userId };
  },
});

// Local-install sign-in. See `backend/localUser.ts` for both gates; on a team
// server `LOCAL_SINGLE_USER` is unset and this refuses.
const LocalUser = BackendCredentials({
  id: 'local-user',
  authorize: async (credentials, ctx) => {
    if (!localSingleUserEnabled() || !localSignInSecretMatches(credentials.secret)) {
      // server/auth provider — keep a plain Error (see comment above).
      // eslint-disable-next-line no-restricted-syntax
      throw new Error('Local sign-in is not available');
    }
    const { userId } = await ctx.runMutation(internal.localUser.ensureLocalUser, {});
    return { userId };
  },
});

// GitHub OAuth — sign-in only. Repo access is granted via the GitHub App
// install flow, not via this OAuth grant.
const GitHubSignIn = GitHub({
  authorization: {
    params: { scope: SIGN_IN_GITHUB_SCOPES.join(' ') },
  },
});

/**
 * Who may create an account on a team server:
 *
 * - the first person, who becomes its admin
 * - an address that matches SIGN_UP_EMAILS (`*` matches anyone)
 * - an address with a pending email invite, if the sign-up proves the
 *   address (GitHub, Google, or a password on a server that sends codes)
 * - anyone signing up with a password from a valid invite or join link
 *
 * A join link cannot reach this check through GitHub or Google, because the
 * OAuth flow does not carry it, so those sign-ups need one of the others.
 */
async function signUpPermitted(
  ctx: GenericMutationCtx<DataModel>,
  email: string | undefined,
  signUpToken: string | undefined,
  addressProved: boolean,
): Promise<boolean> {
  if ((await ctx.db.query('users').first()) === null) return true;
  if (signUpListMatches(email)) return true;
  if (email && addressProved) {
    for (const address of new Set([email, email.trim().toLowerCase()])) {
      const invites = await ctx.db
        .query('workspaceInvites')
        .withIndex('by_email', (q) => q.eq('email', address))
        .collect();
      if (invites.some((i) => !i.acceptedAt)) return true;
    }
  }
  if (signUpToken) {
    const link = await ctx.db
      .query('workspaceJoinLinks')
      .withIndex('by_token', (q) => q.eq('token', signUpToken))
      .unique();
    if (link) return true;
    const invite = await ctx.db
      .query('workspaceInvites')
      .withIndex('by_token', (q) => q.eq('token', signUpToken))
      .unique();
    if (invite && !invite.acceptedAt) return true;
  }
  return false;
}

/**
 * True when an unproved account has no way in that skips proving the
 * address: email is configured and none of its password accounts is marked
 * as not needing a code.
 */
async function unusableUntilProved(ctx: GenericMutationCtx<DataModel>, userId: Id<'users'>): Promise<boolean> {
  if (!emailConfigured()) return false;
  const accounts = await ctx.db
    .query('authAccounts')
    .withIndex('userIdAndProvider', (q) => q.eq('userId', userId).eq('provider', 'password'))
    .collect();
  return accounts.every((a) => !a.emailVerified);
}

export const { auth, signIn, signOut, store, isAuthenticated } = backendAuth({
  providers: [
    GitHubSignIn,
    Google,
    // Without an email service there is no way to deliver a code, so a
    // password account is usable straight away and cannot be reset. Such an
    // account is also marked so that setting up email later does not ask it
    // for a code (backend/passwordAccounts.ts).
    Password({
      // The default keeps only the email address. Keep the name from the
      // sign-up form too.
      // `signUpToken` is the invite or join link the person signed up from.
      // `signUpPermitted` reads it and it is never stored.
      profile: (params) => {
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        const token = typeof params.signUpToken === 'string' ? params.signUpToken.trim() : '';
        const email = typeof params.email === 'string' ? params.email.trim().toLowerCase() : String(params.email ?? '').trim().toLowerCase();
        return {
          email,
          ...(name ? { name } : {}),
          ...(token ? { signUpToken: token } : {}),
        };
      },
      ...(emailConfigured() ? { reset: PasswordResetEmail, verify: EmailVerification } : {}),
    }),
    DesktopTicket,
    LocalUser,
  ],
  // Long JWT + sliding session. The Backend Auth defaults (1h JWT,
  // 30d total/inactive) made the desktop tray refresh hourly and capped
  // sessions at a flat 30d regardless of activity. With the values below,
  // the JWT lasts a day (so refresh races are rare), the session keeps
  // sliding as long as the user is active (30d idle = logout), and the
  // hard cap is a year so a long-lived session does eventually re-auth.
  jwt: {
    durationMs: 1000 * 60 * 60 * 24, // 24 hours
  },
  session: {
    totalDurationMs: 1000 * 60 * 60 * 24 * 365, // 1 year
    inactiveDurationMs: 1000 * 60 * 60 * 24 * 30, // 30 days idle
  },
  callbacks: {
    // Merge sign-ins on the same email into a single users row, and don't
    // clobber user-chosen name/image with whatever the OAuth provider returns
    // on each login. Linking happens whenever the incoming sign-in has a
    // verified email (OAuth always counts; Password counts after the
    // verification code is entered). The existing row does not need to have
    // been verified. An OAuth login proves the caller controls the email, and
    // whoever controls the email is the legitimate owner of any prior
    // unverified stub on that address.
    async createOrUpdateUser(ctxArg, { existingUserId, type, profile, provider }) {
      // The callback types ctx as GenericMutationCtx<AnyDataModel>, which
      // doesn't expose our schema's indexes. Re-cast to our concrete model
      // so `.withIndex('email', ...)` on the authTables-provided users
      // table typechecks.
      const ctx = ctxArg as unknown as GenericMutationCtx<DataModel>;
      const isEmailVerified = profile.emailVerified === true || type === 'oauth';
      const email = typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : undefined;
      const profileName = typeof profile.name === 'string' ? profile.name : undefined;
      const profileImage = typeof profile.image === 'string' ? profile.image : undefined;

      let userId = existingUserId;
      if (userId === null && email && isEmailVerified) {
        const matches = await ctx.db
          .query('users')
          .withIndex('email', (q) => q.eq('email', email))
          .take(2);
        // Link only to an account nobody else can be using. A proved address
        // is safe. So is an unproved one that cannot be signed into: with
        // email configured, a password account needs its code first. But a
        // password account made while email was off is exempt from the code
        // (backend/passwordAccounts.ts), so whoever typed that password can
        // still sign in. Linking would give them this person's account.
        const match = matches.length === 1 ? matches[0] : null;
        if (match && (match.emailVerificationTime !== undefined || (await unusableUntilProved(ctx, match._id)))) {
          userId = match._id;
        }
      }

      if (userId !== null) {
        const existing = await ctx.db.get(userId);
        const patch: Record<string, unknown> = {};
        if (isEmailVerified && existing?.emailVerificationTime === undefined) {
          patch.emailVerificationTime = Date.now();
        }
        if (!existing?.name && profileName) patch.name = profileName;
        if (!existing?.image && profileImage) patch.image = profileImage;
        if (email && !existing?.email) patch.email = email;
        if (Object.keys(patch).length > 0) await ctx.db.patch(userId, patch);
        return userId;
      }

      if (localSingleUserEnabled() && provider.id !== 'local-user') {
        throwAppError('PRECONDITION', {
          hint: 'sign-up-not-allowed',
          message: 'This Statecraft instance is running in local single-user mode.',
        });
      }
      const signUpToken = typeof profile.signUpToken === 'string' ? profile.signUpToken : undefined;
      if (provider.id !== 'local-user' && !(await signUpPermitted(ctx, email, signUpToken, isEmailVerified || emailConfigured()))) {
        throwAppError('PRECONDITION', {
          hint: 'sign-up-not-allowed',
          message: 'This server only accepts people who have been invited. Ask your team for an invite link.',
        });
      }
      const insertData: Record<string, unknown> = {};
      if (email) insertData.email = email;
      if (profileName) insertData.name = profileName;
      if (profileImage) insertData.image = profileImage;
      if (isEmailVerified) insertData.emailVerificationTime = Date.now();
      const newUserId = await ctx.db.insert('users', insertData);
      // The account row is written after this callback returns, so mark it
      // once this transaction has committed.
      if (provider.id === 'password' && email && !emailConfigured()) {
        await ctx.scheduler.runAfter(0, internal.passwordAccounts.exemptNewAccount, { email });
      }
      return newUserId;
    },
  },
});
