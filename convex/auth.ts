import { convexAuth } from '@convex-dev/auth/server';
import { Password } from '@convex-dev/auth/providers/Password';
import { Email } from '@convex-dev/auth/providers/Email';
import { ConvexCredentials } from '@convex-dev/auth/providers/ConvexCredentials';
import GitHub from '@auth/core/providers/github';
import Google from '@auth/core/providers/google';
import type { GenericMutationCtx } from 'convex/server';
import type { DataModel } from './_generated/dataModel';
import { internal } from './_generated/api';
import { sendMail } from './email';
import { localSignInSecretMatches, localSingleUserEnabled } from './localUser';
import { throwAppError } from './lib/appErrors';
import { emailConfigured, signUpAllowed } from './lib/signInConfig';
import {
  emailVerificationTemplate,
  passwordResetTemplate,
} from './emailTemplates';

// Sign-in OAuth needs only the user's identity. Repo access is granted
// separately via the GitHub App install flow (see `convex/githubApp.ts` and
// the editor's Account → GitHub access section).
const SIGN_IN_GITHUB_SCOPES = ['read:user', 'user:email'] as const;

const RESET_CODE_TTL_SECONDS = 15 * 60;
const VERIFY_CODE_TTL_SECONDS = 15 * 60;
const CODE_LENGTH = 8;

// Numeric OTP. Both flows (reset + email verification) require the account
// email alongside the code, so a short code is secure enough: Convex Auth
// rate-limits failed attempts to 10/hour by default.
async function generateNumericCode(): Promise<string> {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => (b % 10).toString()).join('');
}

const PasswordResetEmail = Email({
  id: 'password-reset',
  maxAge: RESET_CODE_TTL_SECONDS,
  generateVerificationToken: generateNumericCode,
  async sendVerificationRequest({ identifier: email, token }) {
    const { subject, html, text } = passwordResetTemplate({
      code: token,
      expiresInMinutes: Math.round(RESET_CODE_TTL_SECONDS / 60),
    });
    await sendMail({ to: email, subject, html, text });
  },
});

const EmailVerification = Email({
  id: 'email-verification',
  maxAge: VERIFY_CODE_TTL_SECONDS,
  generateVerificationToken: generateNumericCode,
  async sendVerificationRequest({ identifier: email, token }) {
    const { subject, html, text } = emailVerificationTemplate({
      code: token,
      expiresInMinutes: Math.round(VERIFY_CODE_TTL_SECONDS / 60),
    });
    await sendMail({ to: email, subject, html, text });
  },
});

// Custom provider that lets the desktop tray exchange a PKCE-style
// (ticketId, codeVerifier) pair for a fresh session. The ticket is minted by
// `desktopAuth.mintTicket` after the user confirms the handoff in the
// browser; the tray proves possession by supplying the `codeVerifier` whose
// sha256 matches the stored `challenge`. Returning `{ userId }` hands the
// rest of the session lifecycle (row insert, JWT, refresh token) off to
// `@convex-dev/auth`'s own machinery, so none of it is reimplemented here.
const DesktopTicket = ConvexCredentials({
  id: 'desktop-ticket',
  authorize: async (credentials, ctx) => {
    const ticketId = credentials.ticketId;
    const codeVerifier = credentials.codeVerifier;
    if (typeof ticketId !== 'string' || typeof codeVerifier !== 'string') {
      // @convex-dev/auth provider — keep a plain Error so its own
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

// Local-install sign-in. See `convex/localUser.ts` for both gates; on a hosted
// deployment `LOCAL_SINGLE_USER` is unset and this refuses.
const LocalUser = ConvexCredentials({
  id: 'local-user',
  authorize: async (credentials, ctx) => {
    if (!localSingleUserEnabled() || !localSignInSecretMatches(credentials.secret)) {
      // @convex-dev/auth provider — keep a plain Error (see comment above).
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

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    GitHubSignIn,
    Google,
    // Without an email service there is no way to deliver a code, so a
    // password account is usable straight away and cannot be reset (an owner
    // can remove it and the person signs up again).
    Password(emailConfigured() ? { reset: PasswordResetEmail, verify: EmailVerification } : {}),
    DesktopTicket,
    LocalUser,
  ],
  // Long JWT + sliding session. The Convex Auth defaults (1h JWT,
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
      const email = typeof profile.email === 'string' ? profile.email : undefined;
      const profileName = typeof profile.name === 'string' ? profile.name : undefined;
      const profileImage = typeof profile.image === 'string' ? profile.image : undefined;

      let userId = existingUserId;
      if (userId === null && email && isEmailVerified) {
        const matches = await ctx.db
          .query('users')
          .withIndex('email', (q) => q.eq('email', email))
          .take(2);
        // With email configured, an unverified password account cannot be
        // signed into until its code is entered, so handing it to whoever
        // proves the address is safe. Without email, anyone can create a
        // usable password account for any address, so linking an OAuth
        // sign-in to it would give the person who typed that password the
        // OAuth user's account. Only verified rows link there.
        const match = matches.length === 1 ? matches[0] : null;
        if (match && (emailConfigured() || match.emailVerificationTime !== undefined)) {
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

      if (provider.id !== 'local-user' && !signUpAllowed(email)) {
        throwAppError('PRECONDITION', {
          hint: 'sign-up-not-allowed',
          message:
            'This server does not accept new accounts for that email address. Ask whoever runs it to add you.',
        });
      }
      const insertData: Record<string, unknown> = {};
      if (email) insertData.email = email;
      if (profileName) insertData.name = profileName;
      if (profileImage) insertData.image = profileImage;
      if (isEmailVerified) insertData.emailVerificationTime = Date.now();
      const newUserId = await ctx.db.insert('users', insertData);
      return newUserId;
    },
  },
});
