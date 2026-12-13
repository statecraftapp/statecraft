// The command a failed design-system import offers the user to run, such as
// the folder's install command, and what the daemon checks it against: the
// import run and its folder. `SetupCommandPanel` shows it with a button in
// Local mode and the desktop app, and as text on a team server.

import type { SetupCommand, SetupCommandTarget } from '../../lib/desktopTypes'

export function importSetupCommand(run: {
  _id: string
  status: string
  lastErrorCommand?: SetupCommand
  folderLocalPath?: string
}): { command: SetupCommand; target: SetupCommandTarget } | null {
  if (run.status !== 'failed' || !run.lastErrorCommand) return null
  const command = run.lastErrorCommand
  return {
    command,
    // The folder the import reads. A run from before the folder path was
    // recorded falls back to the command's own folder.
    target: { importRunId: run._id, repoRoot: run.folderLocalPath?.trim() || command.cwd },
  }
}
