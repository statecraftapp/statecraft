// The browser folder picker is a dialog the editor draws, while callers expect
// the same contract as the desktop app's native picker: one awaited call that
// resolves to a chosen path or null. `requestFolderPick(mode)` opens the dialog
// rendered by `FolderPickerHost` and resolves when the user confirms or cancels.

export type FolderPickMode = 'import-folder' | 'sync-folder' | 'manifest-file'

type Listener = () => void

let pending: {
  mode: FolderPickMode
  resolve: (path: string | null) => void
} | null = null
const listeners = new Set<Listener>()

function notify() {
  for (const l of listeners) l()
}

export function requestFolderPick(
  mode: FolderPickMode = 'import-folder',
): Promise<string | null> {
  // A second request while one is open cancels the first.
  pending?.resolve(null)
  return new Promise((resolve) => {
    pending = {
      mode,
      resolve: (path) => {
        pending = null
        notify()
        resolve(path)
      },
    }
    notify()
  })
}

export function finishFolderPick(path: string | null): void {
  pending?.resolve(path)
}

export function getFolderPickMode(): FolderPickMode | null {
  return pending?.mode ?? null
}

export function isFolderPickOpen(): boolean {
  return pending !== null
}

export function subscribeFolderPick(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
