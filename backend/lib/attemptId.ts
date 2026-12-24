// Shared attempt-fencing primitives for the run kinds that fence worker writes
// on `attemptId` (minted by `newAttemptId` in `lib/runs.ts` on every claim and
// re-dispatch): pr-review (`prReviewRuns.ts`) and the outbound agents
// (`proposalRuns.ts` / `exportRuns.ts`). A refinement (or a
// newer PR push) bumps the row's `attemptId`, so any stale worker still
// mid-generation on the prior attempt is rejected on its next fenced write and
// bows out cleanly.
//
// The copies these replace were byte-identical apart from how they throw:
// prReview raises `err(ERROR_CODES.STALE_ATTEMPT, …)` (parsed by the HTTP
// layer's `[code]` prefix), while proposal/export raise
// `throwAppError('CONFLICT', { hint: 'stale-attempt', … })`. Both paths have to
// keep emitting a message that begins `[stale_attempt] `, because the worker's
// `isStaleAttemptError` matches that literal prefix. This module owns the
// message body; each caller supplies its own thrower and
// prepends the prefix in whichever way its throw path already does.

// The stale-attempt message body, without the `[stale_attempt]` prefix, which
// the thrower adds. Preserve the wording exactly: the worker only keys off the
// prefix, but keeping the body stable avoids churning transcripts and log
// greps.
export function staleAttemptBody(
  expectedAttemptId: string,
  currentAttemptId: string | undefined,
): string {
  return `Row has been re-claimed (expected attemptId ${expectedAttemptId}, current ${currentAttemptId ?? '<none>'}); this worker is now stale.`;
}

// Compare `row.attemptId` against the caller's claimed `expectedAttemptId`; on
// mismatch invoke `onStale` with the standard body. `onStale` has to throw; it
// is typed `never` so callers get control-flow narrowing after this returns.
export function ensureAttemptId(
  row: { attemptId?: string },
  expectedAttemptId: string,
  onStale: (message: string) => never,
): void {
  if (row.attemptId !== expectedAttemptId) {
    onStale(staleAttemptBody(expectedAttemptId, row.attemptId));
  }
}
