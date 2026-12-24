// Whether a run ended because the user cancelled it. Pure, so the Activity
// feed and the run pages read a cancel the same way.

/**
 * A cancel ends a run in one of two ways, both with phase `cancelled`:
 *
 * - A worker that sees the cancel ends the run `idle` (see the processors in
 *   `services/journey-worker`).
 * - A cancel of a run no worker holds ends it `failed` (`cancelRunRow`).
 *
 * A cancelled refinement uses phase `refinement_cancelled` instead, because
 * the earlier result is still there and ready to use.
 */
export function runWasCancelled(run: { status: string; currentPhase?: string | null }): boolean {
  return (run.status === 'idle' || run.status === 'failed') && run.currentPhase === 'cancelled';
}
