// The DB half of the OAuth-nonce store (issue #207 Phase 2). Shared by the
// GitHub manage-repos dance and the GitLab connect dance.
//
// Lifted out of `githubApp.ts`, which owned both mutations when GitHub was the
// only provider. The table keeps its name, `githubUserOAuthStates`, because
// renaming a Backend table costs a migration and the only gain would be a better
// name. `provider` distinguishes the rows; absent ⇒ github, so every row that
// predates this validates unchanged.

import { v } from '../server/runtime/values';
import { internalMutation } from './_generated/server';
import { OAUTH_STATE_MAX_AGE_MS } from './lib/oauthState';

const PROVIDER = v.union(v.literal('github'), v.literal('gitlab'));

export const _create = internalMutation({
  args: {
    userId: v.id('users'),
    state: v.string(),
    redirectTo: v.string(),
    provider: v.optional(PROVIDER),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert('githubUserOAuthStates', {
      state: args.state,
      userId: args.userId,
      redirectTo: args.redirectTo,
      provider: args.provider,
      createdAt: Date.now(),
    });
  },
});

/**
 * Consume a nonce. Single-use: the row is deleted before the expiry check, so a
 * replay of an expired state cannot be distinguished from a replay of a fresh
 * one. Both get null, and neither leaves a row behind to try again.
 *
 * `expectedProvider` fails the consume when a nonce minted for one provider is
 * presented at the other's callback. Without it, a state minted for the (lower
 * privilege) GitHub manage-repos flow could be redeemed at the GitLab callback,
 * which persists a credential.
 */
export const _consume = internalMutation({
  args: { state: v.string(), expectedProvider: v.optional(PROVIDER) },
  returns: v.union(
    v.null(),
    v.object({
      userId: v.id('users'),
      redirectTo: v.string(),
    }),
  ),
  handler: async (ctx, { state, expectedProvider }) => {
    const row = await ctx.db
      .query('githubUserOAuthStates')
      .withIndex('by_state', (q) => q.eq('state', state))
      .unique();
    if (!row) return null;
    await ctx.db.delete(row._id);
    if (Date.now() - row.createdAt > OAUTH_STATE_MAX_AGE_MS) return null;
    if ((row.provider ?? 'github') !== (expectedProvider ?? 'github')) return null;
    return { userId: row.userId, redirectTo: row.redirectTo };
  },
});
