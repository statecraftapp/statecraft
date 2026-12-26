import { useState } from 'react'
import { useMutation, useQuery } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import type { TrashedFrame } from '../../collab/frameTrash'
import { formatDate } from '../../lib/relativeTime'
import { runtimeConfig } from '../../lib/runtimeConfig'
import { useProject } from '../../store/ProjectContext'
import { Button, Callout, Modal, Row, Stack, StatusStrip, Text } from '../../ui'
import { PanelFooter } from '../../ui/Editor/Panels'
import { deletedFramesText, frameRestoredText } from './trashText'

/** Compact inline notice saying the frames this person just deleted are in Trash, with Undo. */
export function DeletedFramesNotice() {
  const { deletedFrameIds, dismissDeletedFrames, framesInTrash, isReadOnly, restoreFrames } = useProject()
  const frames = framesInTrash.filter((f) => deletedFrameIds.includes(f.id))
  const text = deletedFramesText(frames)
  if (!text || isReadOnly) return null
  return (
    <StatusStrip
      title={text}
      actions={
        <Button size="sm" variant="secondary" onClick={() => restoreFrames(frames.map((f) => f.id))}>
          Undo
        </Button>
      }
      onDismiss={dismissDeletedFrames}
    />
  )
}

/** Opens the project's deleted frames, from the foot of the States panel. Hidden when empty. */
export function FrameTrash({ projectId }: { projectId: string }) {
  const { framesInTrash } = useProject()
  const [open, setOpen] = useState(false)
  if (framesInTrash.length === 0 && !open) return null
  return (
    <PanelFooter>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        {framesInTrash.length > 0 ? `Trash (${framesInTrash.length})` : 'Trash'}
      </Button>
      {open && <FrameTrashDialog projectId={projectId as Id<'projects'>} onClose={() => setOpen(false)} />}
    </PanelFooter>
  )
}

function FrameTrashDialog({ projectId, onClose }: { projectId: Id<'projects'>; onClose: () => void }) {
  const { activeWorkspaceId, framesInTrash, isReadOnly, restoreFrames } = useProject()
  const { localMode } = runtimeConfig()
  const members = useQuery(
    api.workspaces.members,
    localMode || !activeWorkspaceId ? 'skip' : { workspaceId: activeWorkspaceId },
  )
  const [deleting, setDeleting] = useState<TrashedFrame | null>(null)
  const [result, setResult] = useState<{ id: number; text: string } | null>(null)
  const say = (text: string) => setResult((last) => ({ id: (last?.id ?? 0) + 1, text }))

  const deletedText = (frame: TrashedFrame) => {
    const member = members?.find((m) => m.userId === frame.deletedBy)
    const who = member?.name ?? member?.email
    return `Deleted on ${formatDate(frame.deletedAt)}${who ? ` by ${who}` : ''}`
  }

  if (deleting) {
    return (
      <DeleteFrameDialog
        projectId={projectId}
        frame={deleting}
        onClose={() => setDeleting(null)}
        onDone={() => {
          say(`"${deleting.name}" has been deleted for good.`)
          setDeleting(null)
        }}
      />
    )
  }
  return (
    <Modal title="Deleted frames" onClose={onClose} align="top">
      <Stack gap={4}>
        {result && (
          <Callout key={result.id} takesFocus size="sm" role="status" tone="success" title={result.text} />
        )}
        {framesInTrash.length === 0 && (
          <Text as="p" tone="secondary">There are no deleted frames.</Text>
        )}
        {framesInTrash.map((frame) => (
          <Row key={frame.id} justify="between" gap={3}>
            <Stack gap={0.5} minWidth={0}>
              <Text weight="medium" truncate>{frame.name}</Text>
              <Text size="sm" tone="secondary">{deletedText(frame)}</Text>
            </Stack>
            {!isReadOnly && (
              <Row gap={2} noShrink>
                <Button
                  size="sm"
                  aria-label={`Restore ${frame.name}`}
                  onClick={() => {
                    restoreFrames([frame.id])
                    say(frameRestoredText(frame, framesInTrash))
                  }}
                >
                  Restore
                </Button>
                <Button size="sm" aria-label={`Delete ${frame.name} for good`} onClick={() => setDeleting(frame)}>
                  Delete for good
                </Button>
              </Row>
            )}
          </Row>
        ))}
      </Stack>
    </Modal>
  )
}

function DeleteFrameDialog({
  projectId,
  frame,
  onClose,
  onDone,
}: {
  projectId: Id<'projects'>
  frame: TrashedFrame
  onClose: () => void
  onDone: () => void
}) {
  const deleteForever = useMutation(api.frames.deleteForever)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      await deleteForever({ projectId, frameId: frame.id })
      onDone()
    } catch (err) {
      console.error(err)
      setFailed(true)
      setBusy(false)
    }
  }

  return (
    <Modal
      tone="danger"
      title="Delete frame for good"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" onClick={() => void confirm()}>
            {busy ? 'Deleting…' : 'Delete for good'}
          </Button>
        </>
      }
    >
      <Stack gap={4}>
        <Text as="p" size="base" lineHeight="normal">
          {`"${frame.name}" will be deleted. Saved versions of this project keep their copy. You cannot undo this.`}
        </Text>
        {failed && <Callout tone="error" size="sm" title="The frame was not deleted. Try again." />}
      </Stack>
    </Modal>
  )
}
