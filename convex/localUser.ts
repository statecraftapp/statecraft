// Single-user sign-in for a local install (`statecraft local start` / the
// desktop app). There is one person on the machine, so there is no account to
// create: the editor and the CLI sign straight in as that one user.
//
// Two gates, both required:
//
// - `LOCAL_SINGLE_USER=1` on the deployment. The launcher sets it on the local
//   backend it starts. A team server does not set it, so the provider
//   refuses there.
// - `LOCAL_SIGNIN_SECRET`, which the caller must present. The backend listens
//   on 127.0.0.1, and every web page open in the user's browser can reach
//   127.0.0.1. Without a secret, any site could mint a session for the local
//   user and read or change their projects. The launcher generates the secret
//   once, keeps it in `~/.statecraft/local/secrets.json` (mode 0600), and hands
//   it only to the editor page it serves itself and to the CLI. A cross-origin
//   page cannot read either.

import { internalMutation } from './_generated/server';
import { v } from '../server/runtime/values';
import { throwAppError } from './lib/appErrors';

export const LOCAL_USER_EMAIL = 'you@statecraft.local';
const LOCAL_USER_NAME = 'You';

export function localSingleUserEnabled(): boolean {
  return process.env.LOCAL_SINGLE_USER === '1';
}

// Constant-time so the comparison does not leak how much of a guess matched.
export function localSignInSecretMatches(presented: unknown): boolean {
  const expected = process.env.LOCAL_SIGNIN_SECRET;
  if (!expected || typeof presented !== 'string') return false;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export const ensureLocalUser = internalMutation({
  args: {},
  returns: v.object({ userId: v.id('users') }),
  handler: async (ctx) => {
    if (!localSingleUserEnabled()) {
      throwAppError('PRECONDITION', { hint: 'local-single-user-disabled' });
    }
    const existing = await ctx.db
      .query('users')
      .withIndex('email', (q) => q.eq('email', LOCAL_USER_EMAIL))
      .first();
    if (existing) return { userId: existing._id };
    const userId = await ctx.db.insert('users', {
      email: LOCAL_USER_EMAIL,
      name: LOCAL_USER_NAME,
      emailVerificationTime: Date.now(),
    });
    return { userId };
  },
});
