// Time limits for the git host requests the worker sends for Backend
// (`backend/gitHostRequests.ts`). Shared by Backend and the worker, so the
// action never stops waiting before the worker's own limit.

/**
 * The most time the worker spends on one job, across all of its requests.
 * A `verify` job can send up to 7 requests, so each request's own limit is
 * not enough.
 */
export const GIT_HOST_JOB_DEADLINE_MS = 60_000;

/**
 * How long a claimed request belongs to the worker that claimed it. After
 * this, another worker can claim it again. Longer than the job deadline, so a
 * worker that is still running a job never loses it.
 */
export const GIT_HOST_LEASE_MS = GIT_HOST_JOB_DEADLINE_MS + 15_000;

/**
 * How long the Backend action waits for an answer. Long enough for a worker to
 * claim the request, restart, have the lease run out, and a second claim to
 * run the whole job.
 */
export const GIT_HOST_WAIT_MS = GIT_HOST_LEASE_MS + GIT_HOST_JOB_DEADLINE_MS + 15_000;

export interface GitHostRequestState {
  status: 'queued' | 'running' | 'done';
  claimedAt?: number;
}

/** Whether a claimed request's lease has run out, so another worker may claim it. */
export function leaseExpired(row: GitHostRequestState, now: number): boolean {
  return row.status === 'running' && (row.claimedAt ?? 0) <= now - GIT_HOST_LEASE_MS;
}

/**
 * What to tell the person when the action stops waiting. A request no worker
 * claimed means the worker is not running. A claimed request means the
 * worker is running and the git host was slow.
 */
export function noAnswerError(row: GitHostRequestState | null): { hint: string; message: string } {
  if (row?.claimedAt !== undefined) {
    return {
      hint: 'request-still-running',
      message:
        'The Statecraft worker was still waiting for the git host when Statecraft stopped waiting. The host may be slow or busy. Try again.',
    };
  }
  return {
    hint: 'worker-no-answer',
    message:
      'The Statecraft worker did not pick up the request, so Statecraft could not reach the git host. Check the worker is running, then try again.',
  };
}
