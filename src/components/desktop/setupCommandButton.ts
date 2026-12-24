// What the setup command panel's Run button shows.

import type { SetupCommand, SetupCommandRun } from '../../lib/desktopTypes'

/**
 * - `ready`: the command has not run, or it failed or was cancelled and can
 *   run again.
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

/** Whether the panel shows Cancel: only while the command runs. */
export function canCancel(run: SetupCommandRun | null): boolean {
  return run?.state === 'running'
}

/** Shown once a cancelled command and everything it started have stopped. */
export const CANCELLED_MESSAGE = 'Cancelled.'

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

/**
 * The React key for a setup command panel. A new command or folder mounts a
 * new panel, so a run of the last command does not hide the Run button for
 * the next one, such as `pnpm install` after `nvm install 20`.
 */
export function setupCommandPanelKey(command: Pick<SetupCommand, 'command' | 'cwd'>): string {
  return `${command.command}\n${command.cwd}`
}

/** What a panel shows when it loads, before the user does anything. */
export type RestoredRun =
  | { kind: 'none' }
  /** A command runs in the folder: show Running and Cancel, and poll it. */
  | { kind: 'running'; run: SetupCommandRun }
  /** The run this page started last has ended. Show how it ended. */
  | { kind: 'finished'; run: SetupCommandRun }
  /** The run this page started last is gone, because Statecraft restarted. */
  | { kind: 'lost' }

/**
 * What a panel shows on load. `running` is the command running in the
 * folder now, from `getRunningSetupCommand`. `last` is the answer for the
 * run this browser tab started last for the same command and folder:
 * `undefined` when it started none, `null` when Statecraft no longer knows it.
 */
export function restoredRun(running: SetupCommandRun | null, last: SetupCommandRun | null | undefined): RestoredRun {
  if (running) return { kind: 'running', run: running }
  if (last === undefined) return { kind: 'none' }
  if (last === null) return { kind: 'lost' }
  return last.state === 'running' ? { kind: 'running', run: last } : { kind: 'finished', run: last }
}

/** The session storage key for the run a tab started for one command and folder. */
export function lastRunStorageKey(command: Pick<SetupCommand, 'command' | 'cwd'>): string {
  return `statecraft.setupCommandRun:${setupCommandPanelKey(command)}`
}

/** Shown when a run was lost to a restart. */
export const RUN_LOST_MESSAGE = 'Statecraft restarted before the command finished. Run it again.'

/**
 * The text shown with a command export verify needs run first. Verify runs in
 * a temporary copy of the repository, which no allow-list on this computer
 * covers, so the run page shows the command as text and has no Run button.
 * `folder` is the install folder relative to the repository root.
 */
export function verifySetupCommandText(command: { reason: string; folder?: string }): string {
  const where =
    !command.folder || command.folder === '.'
      ? "in the repository's root folder"
      : `in the folder ${command.folder} of the repository`
  return `${command.reason} Statecraft does not run it. Run it on the computer that runs the Statecraft worker, ${where}. Then ask the agent to verify again.`
}

/**
 * What the panel says once the command succeeds. A registered design system
 * builds again by itself. A folder import builds again when the user presses
 * Retry, which the import page shows when the run can still be published.
 */
export function setupCommandFinishedText(forImport: boolean, canRetry: boolean): string {
  if (!forImport) return 'The command finished. Statecraft is building again.'
  return canRetry
    ? 'The command finished. Select Retry to build and publish again.'
    : 'The command finished. Start the import again to build with it.'
}
