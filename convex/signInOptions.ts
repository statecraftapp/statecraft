import { query } from './_generated/server';
import {
  emailConfigured,
  githubSignInConfigured,
  googleSignInConfigured,
  signUpListSet,
} from './lib/signInConfig';
import { localSingleUserEnabled } from './localUser';

// Public, unauthenticated: the sign-in screen asks which buttons to draw.
export const get = query({
  args: {},
  handler: async (ctx) => ({
    github: githubSignInConfigured(),
    google: googleSignInConfigured(),
    // Reset and verification codes both travel by email.
    passwordReset: emailConfigured(),
    emailVerification: emailConfigured(),
    // Whether the server can send email at all (notifications, invites).
    email: emailConfigured(),
    localSingleUser: localSingleUserEnabled(),
    // No accounts yet: the first visitor creates the admin account.
    firstAccount: (await ctx.db.query('users').first()) === null,
    // Whether the form offers sign-up to someone with no invite or join link.
    openSignUp: signUpListSet(),
  }),
});
