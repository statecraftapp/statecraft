// One wrapper around every claimed run, whatever kind it is.
//
// It does two things the processors cannot do for themselves:
//
//  1. Catch anything a processor throws outside its own error handling, and
//     fail the run. Without a `.catch()`, a rejection from `processX(...)`
//     would be unhandled and take the whole worker down.
//
//  2. Enforce a time limit per kind. A run that goes past it is failed, and
//     its slot is released. The processor itself cannot be stopped from
//     outside, so it may keep running; its later writes are refused, because
//     the row is terminal or fenced on `attemptId`.
//
// Time a run spends queued for a coding agent that is busy with another run
// does not count against its limit. `RUN_WALL_LIMIT_MS` still ends a run
// that waits too long, so a queue that never moves cannot hold a slot.
// Journeys picked from 1 survey share 1 agent, which builds them 1 at a time.
// The render runs of 1 PR review do the same. The claim
// (`waitsForAgentSibling` in `backend/localAgentTasks.ts`) holds back each one
// until the one before it ends, so they do not wait here.
//
// A worker that dies outright is restarted by the stack, and the next
// worker's boot sweep (`backend/workerSession.ts`) fails whatever it held.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { BackendClientWrapper } from './backendClient.js';
import { log } from './log.js';
import { describeError } from './errors.js';

/** The processor a claim was routed to (`workerClaims.claimAny`'s `kind`). */
export type RunKind =
  | 'journey'
  | 'ds'
  | 'publish'
  | 'prReview'
  | 'proposal'
  | 'export'
  | 'figma'
  | 'trace'
  | 'componentImport'
  | 'previewBuild';

const MINUTE = 60_000;

/**
 * Wall-clock limit per kind. Generous on purpose: this is for a run that has
 * hung, not one that is slow. The kinds that install and build a repository
 * get longer.
 */
export const RUN_TIMEOUT_MS: Record<RunKind, number> = {
  journey: 60 * MINUTE,
  ds: 120 * MINUTE,
  publish: 90 * MINUTE,
  prReview: 120 * MINUTE,
  proposal: 60 * MINUTE,
  export: 120 * MINUTE,
  figma: 60 * MINUTE,
  trace: 60 * MINUTE,
  componentImport: 90 * MINUTE,
  previewBuild: 120 * MINUTE,
};

/**
 * The longest a run may take, counting time spent queued for a coding agent.
 * It must stay under the 3 hours a run token lasts (`RUN_TOKEN_TTL_MS` in
 * `backend/serviceTokens.ts`), so the run ends before its token does.
 */
export const RUN_WALL_LIMIT_MS = 165 * MINUTE;

/** Lets code inside a run stop and start the run's time limit. */
const runClock = new AsyncLocalStorage<{ setQueued: (queued: boolean) => void }>();

/**
 * Say whether the current run is queued behind another run for the same
 * coding agent. While it is, the run's time limit does not run. Does nothing
 * outside a tracked run.
 */
export function setRunQueued(queued: boolean): void {
  runClock.getStore()?.setQueued(queued);
}

export interface TrackedRunOpts {
  client: BackendClientWrapper;
  /** The worker token. `failRun` takes it, so a run can be failed after its own token has gone. */
  serviceToken: string;
  /** The run's own token, deleted when the processor has finished. */
  runToken: string;
  kind: RunKind;
  runId: string;
  /** The claim's attempt. The failure write is fenced on it. */
  attemptId?: string;
  onDone: () => void;
}

/**
 * Start a claimed run. Fire-and-forget: the poll loop must not block on it.
 */
export function startTrackedRun(opts: TrackedRunOpts, work: () => Promise<void>): void {
  const { client, serviceToken, runToken, kind, runId, attemptId, onDone } = opts;
  const timeoutMs = RUN_TIMEOUT_MS[kind];
  const wallLimitMs = Math.max(timeoutMs, RUN_WALL_LIMIT_MS);

  let settled = false;
  const settle = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    clearTimeout(wallTimer);
    onDone();
    return true;
  };

  const failRun = async (reason: string, phase: string) => {
    try {
      await client.failRun(serviceToken, runId, reason, {
        phase,
        ...(attemptId ? { expectedAttemptId: attemptId } : {}),
      });
    } catch (err) {
      // The next worker's boot sweep fails it if this cannot.
      log.warn('could not fail the run', { kind, runId, error: describeError(err) });
    }
  };

  // The token expires by itself if this does not land.
  const releaseToken = () =>
    client.releaseRunToken(runToken).catch((err: unknown) => {
      log.warn('could not delete the run token', { kind, runId, error: describeError(err) });
    });

  const timeOut = (reason: string) => {
    if (!settle()) return;
    log.error('run timed out', { kind, runId, timeoutMs, wallLimitMs });
    void failRun(reason, 'timed_out');
    // The processor may still be running, and must not go on using the token.
    void releaseToken();
  };
  const onTimeLimit = () =>
    timeOut(
      `This run did not finish within ${Math.round(timeoutMs / MINUTE)} minutes, so Statecraft stopped it. Start a new run to try again.`,
    );

  // Time counted so far, and when counting last started. `countingSince` is
  // null while the run is queued.
  let counted = 0;
  let countingSince: number | null = Date.now();
  let timer = setTimeout(onTimeLimit, timeoutMs);
  const wallTimer = setTimeout(
    () =>
      timeOut(
        `This run did not finish within ${Math.round(wallLimitMs / MINUTE)} minutes, including time waiting for the coding agent to finish other runs, so Statecraft stopped it. Start a new run to try again.`,
      ),
    wallLimitMs,
  );

  const setQueued = (queued: boolean) => {
    if (settled) return;
    if (queued && countingSince !== null) {
      counted += Date.now() - countingSince;
      countingSince = null;
      clearTimeout(timer);
    } else if (!queued && countingSince === null) {
      countingSince = Date.now();
      timer = setTimeout(onTimeLimit, Math.max(0, timeoutMs - counted));
    }
  };

  void runClock
    .run({ setQueued }, work)
    .catch(async (err: unknown) => {
      if (settled) {
        log.warn('run threw after it had timed out', { kind, runId, error: describeError(err) });
        return;
      }
      log.errorWithCause('run crashed outside its own error handling', err, { kind, runId });
      await failRun(
        `The worker processing this run stopped unexpectedly: ${describeError(err)}`,
        'worker_crashed',
      );
    })
    .finally(() => {
      settle();
      void releaseToken();
    });
}
