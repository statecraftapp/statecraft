import { useState } from 'react'
import { useMutation } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { runtimeConfig } from '../../lib/runtimeConfig'
import { Button, Callout, Modal, Stack, Text } from '../../ui'

/** A set that moved to Trash, for Undo. */
export interface Deleted {
  batchId: string
  name: string
}

export function DeleteProjectDialog({
  project,
  onClose,
  onDeleted,
}: {
  project: { id: Id<'projects'>; name: string }
  onClose: () => void
  onDeleted: (deleted: Deleted) => void
}) {
  const moveToTrash = useMutation(api.trash.moveToTrash)
  // The same for every attempt, so trying again after a lost reply is safe.
  const [batchId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      await moveToTrash({ projectIds: [project.id], from: 'app', batchId })
      onDeleted({ batchId, name: project.name })
    } catch (err) {
      console.error(err)
      setFailed(true)
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Move project to Trash"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Moving…' : 'Move to Trash'}
          </Button>
        </>
      }
    >
      <Stack gap={4}>
        <Text as="p" size="base" lineHeight="normal">
          {runtimeConfig().localMode
            ? `"${project.name}" will move to Trash. Its files will be removed from your sync folder. You can restore both at any time.`
            : `"${project.name}" will move to Trash for everyone in this workspace. Any editor can restore it. Its files will be removed from synced computers.`}
        </Text>
        {failed && <Callout tone="error" size="sm" title="The project was not moved to Trash. Try again." />}
      </Stack>
    </Modal>
  )
}
