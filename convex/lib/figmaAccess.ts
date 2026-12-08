// Whether this user can import from Figma. Two routes, either is enough:
//
//   - the server has its own Figma OAuth app (FIGMA_CLIENT_ID + SECRET), so
//     anyone signed in can connect through it;
//   - the user has connected a Figma personal access token, which needs no app.
//
// With neither, the Figma import entry points are hidden in the editor and
// refused here. Account → Integrations still offers the token route, since
// that is how a user on a server with no app gets access in the first place.

import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { auth } from '../auth';
import { throwAppError } from './appErrors';

export function figmaConfigured(): boolean {
  return !!process.env.FIGMA_CLIENT_ID && !!process.env.FIGMA_CLIENT_SECRET;
}

async function hasFigmaToken(ctx: QueryCtx | MutationCtx, userId: Id<'users'>): Promise<boolean> {
  const row = await ctx.db
    .query('figmaConnections')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .unique();
  return row?.tokenKind === 'pat';
}

// Non-throwing form, for the UI-visibility query. An unauthenticated caller
// gets false.
export async function figmaAccessAllowed(ctx: QueryCtx | MutationCtx): Promise<boolean> {
  const userId = await auth.getUserId(ctx);
  if (!userId) return false;
  return figmaConfigured() || (await hasFigmaToken(ctx, userId));
}

// Throwing form, for every mutation/query that does real work. Returns the
// caller's id so call sites do not resolve it twice.
export async function assertFigmaAccess(ctx: QueryCtx | MutationCtx): Promise<Id<'users'>> {
  const userId = await auth.getUserId(ctx);
  if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
  if (!figmaConfigured() && !(await hasFigmaToken(ctx, userId))) {
    throwAppError('PRECONDITION', {
      hint: 'figma-not-configured',
      message:
        'Connect Figma with a personal access token under Account → Integrations, then try again.',
    });
  }
  return userId;
}
