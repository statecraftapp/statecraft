// What the setup command panel's Run button shows.

import type { SetupCommandRun } from '../../lib/desktopTypes'

/**
 * - `ready`: the command has not run, or it failed and can run again.
 * - `running`: the command is starting or running.
 * - `hidden`: the command succeeded. The build starts again, and the panel
 *   stays until the status refreshes. Showing the button in that time
 *   offered to run a command that had just finished.
 */
export type RunButtonState = 'ready' | 'running' | 'hidden'

export function runButtonState(run: SetupCommandRun | null, starting: boolean): RunButtonState {
  if (starting || run?.state === 'running') return 'running'
  if (run?.state === 'succeeded') return 'hidden'
  return 'ready'
}

/** What the panel does with a poll's answer for its run. */
export type PollOutcome =
  | { kind: 'running'; run: SetupCommandRun }
  | { kind: 'finished'; run: SetupCommandRun }
  /** The run is gone, because the desktop app or the local stack restarted. */
  | { kind: 'lost' }

/**
 * Read a poll's answer. Runs are kept only in memory, so after a restart the
 * answer is `null`. The panel then stops waiting, offers the command again
 * and says the run was lost, rather than show "Running…" for ever.
 */
export function afterPoll(next: SetupCommandRun | null): PollOutcome {
  if (!next) return { kind: 'lost' }
  return next.state === 'running' ? { kind: 'running', run: next } : { kind: 'finished', run: next }
}

/** Shown when a run was lost to a restart. */
export const RUN_LOST_MESSAGE = 'Statecraft restarted before the command finished. Run it again.'
