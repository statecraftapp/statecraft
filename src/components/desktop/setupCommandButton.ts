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
