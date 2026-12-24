// Ending a component-import run that the user cancelled outside the agent loop.
//
// The agent loop checks for a cancel at every turn. The steps before it do not:
// the clone, the component search and the project mint can take a minute or
// more on a large repo. A cancel that lands during one of them leaves the row
// in `cancel_requested`, and the next `status: 'building'` write is rejected
// with a `cancel-state-transition` CONFLICT. Without these helpers that
// rejection reached the run page as a raw server error and the run ended
// "Failed".

import type { Id } from '../../../../backend/_generated/dataModel.js';
import { isStaleAttemptError, isTerminalStateError } from '../backendClient.js';
import { pollStatusSafely } from '../pollStatusSafely.js';
import { log } from '../log.js';

export interface CancelClient {
  getRunStatus(token: string, runId: Id<'runs'>): Promise<{ status: string } | null>;
  updateRun(token: string, runId: Id<'runs'>, patch: { status: 'idle'; currentPhase: string }): Promise<unknown>;
  appendTurn(
    token: string,
    runId: Id<'runs'>,
    turn: { turnIndex: number; role: 'system'; kind: 'phase'; content: string },
  ): Promise<unknown>;
}

/** True when the user has asked to cancel the run. A failed poll counts as no. */
export async function cancelRequested(
  client: Pick<CancelClient, 'getRunStatus'>,
  serviceToken: string,
  runId: Id<'runs'>,
): Promise<boolean> {
  const status = await pollStatusSafely('component-import:step', String(runId), () =>
    client.getRunStatus(serviceToken, runId),
  );
  return status?.status === 'cancel_requested';
}

/** How often `watchForCancel` asks whether the user cancelled. */
export const CANCEL_POLL_MS = 2000;

/**
 * Ask every `intervalMs` whether the user cancelled the run, and abort the
 * returned signal when they have. For a step that cannot check by itself,
 * such as a clone. Call `stop` when the step ends.
 */
export function watchForCancel(
  client: Pick<CancelClient, 'getRunStatus'>,
  serviceToken: string,
  runId: Id<'runs'>,
  intervalMs = CANCEL_POLL_MS,
): { signal: AbortSignal; stop: () => void } {
  const controller = new AbortController();
  let polling = false;
  const timer = setInterval(() => {
    if (polling || controller.signal.aborted) return;
    polling = true;
    void cancelRequested(client, serviceToken, runId)
      .then((cancelled) => {
        if (!cancelled) return;
        log.info('component-import cancel seen during a step; stopping it', { runId: String(runId) });
        clearInterval(timer);
        controller.abort();
      })
      .finally(() => {
        polling = false;
      });
  }, intervalMs);
  timer.unref?.();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

/**
 * Ends the run as cancelled: status `idle`, phase `cancelled`, which the run
 * page shows as "Cancelled." with no error.
 *
 * `beforeEnd` runs first. The run passes the write of the project's frame
 * count, so the page says how many frames the agent built before the cancel.
 */
export async function endCancelled(
  client: CancelClient,
  serviceToken: string,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  beforeEnd?: () => Promise<void>,
): Promise<void> {
  log.info('component-import run cancelled outside the agent loop', { runId: String(runId) });
  await beforeEnd?.().catch((err: unknown) =>
    log.warn('component-import frame count not written before the cancel', { runId: String(runId), error: String(err) }),
  );
  try {
    await client.updateRun(serviceToken, runId, { status: 'idle', currentPhase: 'cancelled' });
  } catch (err) {
    // Someone else already ended the run. Leave their state alone.
    if (isStaleAttemptError(err) || isTerminalStateError(err)) return;
    throw err;
  }
  try {
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'cancelled', cancelled: true }),
    });
  } catch (err) {
    log.warn('component-import cancel transcript write failed', { runId: String(runId), error: String(err) });
  }
}

/**
 * End the run as cancelled when the user has asked to cancel it, and say
 * whether it did. For the last step before the run ends as ready: the update
 * guard lets `cancel_requested` move to `idle`, so a cancel that lands during
 * the render check would otherwise be overwritten by "ready to edit".
 */
export async function endIfCancelled(
  client: CancelClient,
  serviceToken: string,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  beforeEnd?: () => Promise<void>,
): Promise<boolean> {
  if (!(await cancelRequested(client, serviceToken, runId))) return false;
  await endCancelled(client, serviceToken, runId, turnIndex, beforeEnd);
  return true;
}

