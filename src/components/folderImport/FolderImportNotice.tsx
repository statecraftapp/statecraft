import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { Id } from '../../../backend/_generated/dataModel'
import { Button, Callout } from '../../ui'
import { useProjectFolders } from './useProjectFolders'

const SEEN_KEY = 'statecraft.folderImport.seen'

function readSeen(): string[] {
  try {
    const seen: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]')
    return Array.isArray(seen) ? seen.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

/** Says that the sync folder has projects that are not in Statecraft. Shows
 * again only when there is a folder that was not there before. */
export function FolderImportNotice({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const { offered } = useProjectFolders()
  const navigate = useNavigate()
  const [seen, setSeen] = useState(readSeen)
  if (!offered?.some((f) => !seen.includes(f.path))) return null

  const dismiss = () => {
    const paths = offered.map((f) => f.path)
    localStorage.setItem(SEEN_KEY, JSON.stringify(paths))
    setSeen(paths)
  }
  const one = offered.length === 1
  return (
    <Callout
      tone="accent"
      role="status"
      title={
        one
          ? '1 project folder is not in Statecraft. You can import it as a new project.'
          : `${offered.length} project folders are not in Statecraft. You can import them as new projects.`
      }
      actions={
        <Button
          variant="secondary"
          onClick={() => {
            dismiss()
            void navigate({ to: '/w/$workspaceId/folder-import', params: { workspaceId } })
          }}
        >
          {one ? 'View folder' : 'View folders'}
        </Button>
      }
      onDismiss={dismiss}
    />
  )
}
