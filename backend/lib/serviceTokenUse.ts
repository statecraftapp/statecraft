// When a service token's `lastUsedAt` is written.
//
// The worker uses one service token for every call it makes: claims, turns,
// status polls and git host requests. When each call wrote `lastUsedAt`, every
// pair of calls that ran at the same time wrote the same row, and Backend
// retried one of them as a write conflict. A git host request's `complete`
// once failed after all its retries, and the token save waited until "The
// Statecraft worker did not answer".

/** `lastUsedAt` is written at most once in this many milliseconds. */
export const LAST_USED_RESOLUTION_MS = 60_000;

/** Whether a call at `now` should write `lastUsedAt`. */
export function shouldTouchLastUsed(lastUsedAt: number | undefined, now: number): boolean {
  return lastUsedAt === undefined || now - lastUsedAt >= LAST_USED_RESOLUTION_MS || now < lastUsedAt;
}
