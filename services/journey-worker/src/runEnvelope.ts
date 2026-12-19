// One wrapper around every claimed run, whatever kind it is.
//
// It does two things the processors cannot do for themselves:
//
//  1. Catch anything a processor throws outside its own error handling, and
//     fail the run. Without a `.catch()`, a rejection from `processX(...)`
//     would be unhandled and take the whole worker down.
//
//  2. Enforce a wall-clock limit per kind. A run that goes past it is failed,
//     and its slot is released. The processor itself cannot be stopped from
//     outside, so it may keep running; its later writes are refused, because
//     the row is terminal or fenced on `attemptId`.
//
// A worker that dies outright is restarted by the stack, and the next
// worker's boot sweep (`convex/workerSession.ts`) fails whatever it held.

import type { ConvexClientWrapper } from './convexClient.js';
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

export interface TrackedRunOpts {
  client: ConvexClientWrapper;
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

  let settled = false;
  const settle = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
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

  const timer = setTimeout(() => {
    if (!settle()) return;
    log.error('run timed out', { kind, runId, timeoutMs });
    void failRun(
      `This run did not finish within ${Math.round(timeoutMs / MINUTE)} minutes, so Statecraft stopped it. Start a new run to try again.`,
      'timed_out',
    );
    // The processor may still be running, and must not go on using the token.
    void releaseToken();
  }, timeoutMs);

  void work()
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
