import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { Button, StatusStrip } from '../../ui'
import type { Deleted } from './DeleteProjectDialog'
import { restoreText, type RestoreResult } from './trashText'

/** Compact single-line notice saying a project is in Trash, with Undo. */
export function DeletedNotice({
  workspaceId,
  deleted,
  onViewTrash,
  onDismiss,
}: {
  workspaceId: Id<'workspaces'>
  deleted: Deleted
  onViewTrash?: () => void
  onDismiss: () => void
}) {
  const undoBatch = useMutation(api.trash.undoBatch)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [result, setResult] = useState<RestoreResult | null>(null)

  const undo = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      setResult(await undoBatch({ batchId: deleted.batchId }))
    } catch (err) {
      console.error(err)
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  const viewTrash = onViewTrash ? (
    <Button variant="ghost" size="sm" onClick={onViewTrash}>
      View Trash
    </Button>
  ) : (
    <Button variant="ghost" size="sm" asChild>
      <Link to="/w/$workspaceId/trash" params={{ workspaceId }}>
        View Trash
      </Link>
    </Button>
  )

  if (result) {
    const { text, ok } = restoreText(result)
    return (
      <StatusStrip
        tone={ok ? 'success' : 'warning'}
        title={text}
        actions={ok ? undefined : viewTrash}
        onDismiss={onDismiss}
      />
    )
  }

  return (
    <StatusStrip
      tone={failed ? 'error' : 'neutral'}
      title={`"${deleted.name}" moved to Trash.`}
      note={failed ? 'The project was not restored. Try again.' : undefined}
      actions={
        <>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void undo()}>
            {busy ? 'Restoring…' : 'Undo'}
          </Button>
          {viewTrash}
        </>
      }
      onDismiss={onDismiss}
    />
  )
}
