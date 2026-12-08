import { query } from './_generated/server';
import {
  emailConfigured,
  githubSignInConfigured,
  googleSignInConfigured,
} from './lib/signInConfig';
import { localSingleUserEnabled } from './localUser';

// Public, unauthenticated: the sign-in screen asks which buttons to draw.
export const get = query({
  args: {},
  handler: async () => ({
    github: githubSignInConfigured(),
    google: googleSignInConfigured(),
    // Reset and verification codes both travel by email.
    passwordReset: emailConfigured(),
    emailVerification: emailConfigured(),
    // Whether the server can send email at all (notifications, invites).
    email: emailConfigured(),
    localSingleUser: localSingleUserEnabled(),
  }),
});
