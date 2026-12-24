import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { Button, Callout } from '../../ui'
import type { Deleted } from './DeleteProjectDialog'
import { restoreText, type RestoreResult } from './trashText'

/** Says that a project is in Trash, with Undo. Stays until dismissed. */
export function DeletedNotice({
  workspaceId,
  deleted,
  onDismiss,
}: {
  workspaceId: Id<'workspaces'>
  deleted: Deleted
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

  const viewTrash = (
    <Button asChild>
      <Link to="/w/$workspaceId/trash" params={{ workspaceId }}>
        View Trash
      </Link>
    </Button>
  )
  if (result) {
    const { text, ok } = restoreText(result)
    return (
      <Callout
        key="result"
        takesFocus
        role="status"
        tone={ok ? 'success' : 'warning'}
        title={text}
        actions={ok ? undefined : viewTrash}
        onDismiss={onDismiss}
      />
    )
  }
  return (
    <Callout
      key="deleted"
      takesFocus
      role="status"
      tone="accent"
      title={`"${deleted.name}" is in Trash.`}
      note={failed ? 'The project was not restored. Try again.' : undefined}
      actions={
        <>
          <Button onClick={() => void undo()}>{busy ? 'Restoring…' : 'Undo'}</Button>
          {viewTrash}
        </>
      }
      onDismiss={onDismiss}
    />
  )
}
