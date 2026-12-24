import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { Button, Callout } from '../../ui'
import { restoreText } from './trashText'

/** Says which projects and frames are in Trash because their folders or files
 * were deleted on a computer. Each set has 1 Undo. */
export function DiskDeletesNotice({
  workspaceId,
  readOnly,
}: {
  workspaceId: Id<'workspaces'>
  readOnly: boolean
}) {
  const sets = useQuery(api.trash.diskDeletes, { workspaceId })
  const undoBatch = useMutation(api.trash.undoBatch)
  const markRead = useMutation(api.notifications.markRead)
  const navigate = useNavigate()
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null)

  const undo = async (batchId: string) => {
    if (busy) return
    setBusy(batchId)
    setFailed(null)
    try {
      setResult(restoreText(await undoBatch({ batchId })))
    } catch (err) {
      console.error(err)
      setFailed(batchId)
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      {result && (
        <Callout
          takesFocus
          role="status"
          tone={result.ok ? 'success' : 'warning'}
          title={result.text}
          onDismiss={() => setResult(null)}
        />
      )}
      {sets?.map((set) => {
        const view = set.href.endsWith('/trash')
          ? 'View Trash'
          : set.href.includes('/p/')
            ? 'Open project'
            : null
        const note = failed === set.batchId ? 'Nothing was restored. Try again.' : undefined
        return (
          <Callout
            key={set._id}
            role="status"
            tone="accent"
            title={set.title}
            note={readOnly ? 'Ask an editor to restore them.' : note}
            actions={
              <>
                {!readOnly && (
                  <Button onClick={() => void undo(set.batchId)}>
                    {busy === set.batchId ? 'Restoring…' : 'Undo'}
                  </Button>
                )}
                {view && <Button onClick={() => void navigate({ to: set.href })}>{view}</Button>}
              </>
            }
            onDismiss={() => {
              markRead({ id: set._id }).catch((err) => console.error('[app error] markRead', err))
            }}
          />
        )
      })}
    </>
  )
}
