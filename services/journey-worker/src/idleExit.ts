// When a worker started with EXIT_AFTER_IDLE_MS stops.
//
// The worker serves two queues: runs, and requests that carry a git access
// token (`gitHostRequests/processor.ts`). Either one in progress keeps it
// running, and either one starting or finishing restarts the idle clock.
// Exiting with a token request in progress would leave the person who saved
// a token waiting 90 seconds for an answer that never comes.

export interface IdleState {
  /** `EXIT_AFTER_IDLE_MS`. 0 means the worker runs until it is stopped. */
  exitAfterIdleMs: number;
  /** Runs in progress. */
  runsInFlight: number;
  /** Git host requests in progress. */
  gitHostRequestsInFlight: number;
  /** The last time a run or a git host request started or finished. */
  lastNonIdleAt: number;
  now: number;
}

export function shouldExitIdle(s: IdleState): boolean {
  return (
    s.exitAfterIdleMs > 0 &&
    s.runsInFlight === 0 &&
    s.gitHostRequestsInFlight === 0 &&
    s.now - s.lastNonIdleAt >= s.exitAfterIdleMs
  );
}
