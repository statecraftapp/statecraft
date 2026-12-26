import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { Button, StatusStrip } from '../../ui'
import { restoreText } from './trashText'

/**
 * Quiet, single-line strip saying when projects or frames moved to Trash
 * because their folders or files were deleted on a computer. Multiple batches
 * collapse into one bar so they never stack and push the projects list down.
 */
export function DiskDeletesNotice({
  workspaceId,
  readOnly,
  onViewTrash,
}: {
  workspaceId: Id<'workspaces'>
  readOnly: boolean
  onViewTrash?: () => void
}) {
  const sets = useQuery(api.trash.diskDeletes, { workspaceId })
  const undoBatch = useMutation(api.trash.undoBatch)
  const markRead = useMutation(api.notifications.markRead)
  const navigate = useNavigate()
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)

  const undo = async (batchId: string) => {
    if (busy) return
    setBusy(batchId)
    setFailed(null)
    setWarning(null)
    try {
      const next = restoreText(await undoBatch({ batchId }))
      // On full success the restored project reappears immediately; only surface warnings.
      if (!next.ok) setWarning(next.text)
    } catch (err) {
      console.error(err)
      setFailed(batchId)
    } finally {
      setBusy(null)
    }
  }

  const dismissAll = (ids: Id<'notifications'>[]) => {
    for (const id of ids) {
      markRead({ id }).catch((err) => console.error('[app error] markRead', err))
    }
  }

  const openTrash = () => {
    if (onViewTrash) {
      onViewTrash()
    } else {
      void navigate({ to: '/w/$workspaceId/trash', params: { workspaceId } })
    }
  }

  const activeSets = sets ?? []
  const single = activeSets.length === 1 ? activeSets[0] : null

  return (
    <>
      {warning && (
        <StatusStrip
          tone="warning"
          title={warning}
          onDismiss={() => setWarning(null)}
        />
      )}

      {single && (() => {
        const isTrashLink = single.href.endsWith('/trash')
        const viewLabel = isTrashLink
          ? 'View Trash'
          : single.href.includes('/p/')
            ? 'Open project'
            : null
        const note = failed === single.batchId
          ? 'Nothing was restored. Try again.'
          : readOnly
            ? 'Ask an editor to restore them.'
            : undefined
        return (
          <StatusStrip
            tone={failed === single.batchId ? 'error' : 'neutral'}
            title={single.title}
            note={note}
            actions={
              <>
                {!readOnly && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy === single.batchId}
                    onClick={() => void undo(single.batchId)}
                  >
                    {busy === single.batchId ? 'Restoring…' : 'Undo'}
                  </Button>
                )}
                {viewLabel && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (isTrashLink && onViewTrash) onViewTrash()
                      else void navigate({ to: single.href })
                    }}
                  >
                    {viewLabel}
                  </Button>
                )}
              </>
            }
            onDismiss={() => dismissAll([single._id])}
          />
        )
      })()}

      {activeSets.length > 1 && (
        <StatusStrip
          tone="neutral"
          title={`${activeSets.length} sets of files were removed on disk and moved to Trash.`}
          note={readOnly ? 'Ask an editor to restore them.' : undefined}
          actions={
            <Button size="sm" variant="secondary" onClick={openTrash}>
              Review in Trash
            </Button>
          }
          onDismiss={() => dismissAll(activeSets.map((s) => s._id))}
          dismissLabel="Dismiss all"
        />
      )}
    </>
  )
}
