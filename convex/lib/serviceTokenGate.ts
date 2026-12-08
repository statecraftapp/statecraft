// The read-side service-token gate shared by the worker-facing queries on the
// run modules (journey-import / proposal / export). Each of these was inlining
// the same three lines roughly six times per module: `peekServiceToken` (no
// lastUsedAt write, so it is safe in a query), a `journey:run` scope check, and
// a TOKEN_INVALID throw.
//
// Mutations that want the lastUsedAt liveness bump keep calling
// `requireServiceToken` directly; this is query-only.

import type { QueryCtx, MutationCtx } from '../_generated/server';
import { peekServiceToken, normalizeBearer } from '../serviceTokens';
import { throwAppError } from './appErrors';

export async function requireJourneyRunPeek(
  ctx: QueryCtx | MutationCtx,
  serviceToken: string,
): Promise<void> {
  const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (!resolved.scopes.includes('journey:run')) {
    throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
  }
}
