// Cancel polls must never kill a run.
//
// Every agent loop checks the run's status at its turn boundaries so a user's
// Cancel takes effect between tool calls. Those checks were bare `await
// client.getRunStatus(...)` with no guard, which quietly made a *network blip*
// as fatal as a real error: on 2026-08-06 a DS-import run died at exactly such
// a line (`dsImport/agentLoop.ts`) because a fetch failed while the machine's
// network was wedged. The agent was fine. The build was fine. The status poll
// killed it.
//
// The precedent for the right behaviour was already in the tree — the mid-build
// cancel poller in `dsImport/tools.ts` has always carried
// `.catch(() => {})` with the comment "a transient Backend blip shouldn't kill
// the build". It simply never got applied to the loop boundaries.
//
// Safe because `null` is already the "carry on" answer at every call site:
// they all test `status?.status === 'cancel_requested'`. A poll we could not
// perform is indistinguishable from a poll that said "not cancelled", and the
// next turn boundary asks again.

import { log } from './log.js';
import { describeError } from './errors.js';

export async function pollStatusSafely<T>(
  label: string,
  runId: string,
  fn: () => Promise<T | null>,
): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    // `warn`, not `error`: the transport already retried underneath, the run is
    // continuing, and mirroring this to the error tracker would alert on a
    // condition that resolved itself.
    log.warn('status poll failed — continuing (treating as not cancelled)', {
      label,
      runId,
      error: describeError(err),
    });
    return null;
  }
}
