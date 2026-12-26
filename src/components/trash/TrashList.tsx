import { useState } from 'react'
import { useMutation } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { useProjectFolders } from '../folderImport/useProjectFolders'
import { projectCount, restoreText, type TrashedProject } from './trashText'
import { formatDate } from '../../lib/relativeTime'
import { runtimeConfig } from '../../lib/runtimeConfig'
import {
  ActionMenu, Badge, Button, Callout, Checkbox, Modal, Row, Stack, StatusStrip, Table,
  TableCell, TableRow, Text,
} from '../../ui'

export type TrashedProjectItem = TrashedProject & {
  _id: Id<'projects'>
  editsDesignSystem: Id<'designSystems'> | null
}

/** Shared Trash table used both inline on Projects and on /w/$workspaceId/trash. */
export function TrashList({
  projects,
  canEdit,
  emptyTrigger,
}: {
  projects: TrashedProjectItem[]
  canEdit: boolean
  /** When false, hides the internal Empty Trash button (e.g. caller renders its own trigger). */
  emptyTrigger?: boolean
}) {
  const { localMode } = runtimeConfig()
  const restore = useMutation(api.trash.restore)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(new Set())
  const [deleting, setDeleting] = useState<TrashedProjectItem[] | null>(null)
  const [notice, setNotice] = useState<{
    id: number
    text: string
    tone: 'warning' | 'error'
  } | null>(null)
  const say = (text: string, tone: 'warning' | 'error') =>
    setNotice((last) => ({ id: (last?.id ?? 0) + 1, text, tone }))

  // Someone else may have restored or deleted a picked project.
  const selected = projects.filter((p) => picked.has(p._id))

  const onRestore = async (items: TrashedProjectItem[]) => {
    const ids = items.map((p) => p._id)
    if (ids.some((id) => restoringIds.has(id))) return
    setRestoringIds((prev) => new Set([...prev, ...ids]))
    setNotice(null)
    try {
      const { text, ok } = restoreText(await restore({ projectIds: ids }))
      // On full success the row disappears immediately; only surface partial/blocked warnings.
      if (!ok) say(text, 'warning')
      setPicked((prev) => {
        const next = new Set(prev)
        ids.forEach((id) => next.delete(id))
        return next
      })
    } catch (err) {
      console.error(err)
      say(
        `The ${items.length === 1 ? 'project was' : 'projects were'} not restored. Try again.`,
        'error',
      )
    } finally {
      setRestoringIds((prev) => {
        const next = new Set(prev)
        ids.forEach((id) => next.delete(id))
        return next
      })
    }
  }

  const toggle = (id: string) =>
    setPicked((now) => {
      const next = new Set(now)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const { all: folders } = useProjectFolders()
  const columns = [
    ...(canEdit ? ['20px'] : []),
    'minmax(0, 1.9fr)',
    '1fr',
    ...(localMode ? [] : ['1fr']),
    ...(canEdit ? ['auto'] : []),
  ].join(' ')

  return (
    <Stack gap={4}>
      {notice && (
        <StatusStrip
          key={notice.id}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          tone={notice.tone}
          title={notice.text}
          onDismiss={() => setNotice(null)}
        />
      )}

      {canEdit && projects.length > 0 && (selected.length > 0 || emptyTrigger !== false) && (
        <Row justify="between" gap={3}>
          {selected.length > 0 ? (
            <Row gap={2}>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void onRestore(selected)}
                disabled={selected.some((p) => restoringIds.has(p._id))}
              >
                {selected.some((p) => restoringIds.has(p._id))
                  ? 'Restoring…'
                  : `Restore ${projectCount(selected.length)}`}
              </Button>
              <Button size="sm" onClick={() => setDeleting(selected)}>
                Delete {selected.length} for good
              </Button>
            </Row>
          ) : (
            <Text size="sm" tone="secondary">
              Projects stay in Trash until you delete them for good.
            </Text>
          )}
          {emptyTrigger !== false && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setDeleting(projects)}
            >
              Empty Trash
            </Button>
          )}
        </Row>
      )}

      {projects.length === 0 ? (
        <Stack paddingY={16}>
          <Text as="p" tone="secondary" align="center">
            Trash is empty.
          </Text>
        </Stack>
      ) : (
        <Table columns={columns} label="Projects in Trash">
          <TableRow header>
            {canEdit && (
              <TableCell header>
                <Checkbox
                  aria-label="Select all projects"
                  checked={selected.length === projects.length}
                  onChange={(e) =>
                    setPicked(new Set(e.target.checked ? projects.map((p) => p._id) : []))
                  }
                />
              </TableCell>
            )}
            <TableCell header>Name</TableCell>
            <TableCell header>Deleted</TableCell>
            {!localMode && <TableCell header>Deleted by</TableCell>}
            {canEdit && <TableCell header />}
          </TableRow>
          {projects.map((p) => {
            const busy = restoringIds.has(p._id)
            return (
              <TableRow key={p._id}>
                {canEdit && (
                  <TableCell>
                    <Checkbox
                      aria-label={`Select ${p.name}`}
                      checked={picked.has(p._id)}
                      onChange={() => toggle(p._id)}
                    />
                  </TableCell>
                )}
                <TableCell>
                  <Stack gap={0.5}>
                    <Row gap={2}>
                      <Text weight="medium" truncate>{p.name}</Text>
                      {p.editsDesignSystem && <Badge>Component edit</Badge>}
                    </Row>
                    {folders?.some((f) => f.linkedProjectId === p._id) && (
                      <Text size="xs" tone="secondary">
                        Its folder is on this computer. Restore the project to sync it again.
                      </Text>
                    )}
                  </Stack>
                </TableCell>
                <TableCell>
                  <Stack gap={0.5}>
                    <Text size="sm">{formatDate(p.trashedAt)}</Text>
                    {p.trashedFrom === 'folder' && (
                      <Text size="xs" tone="secondary">Folder deleted</Text>
                    )}
                  </Stack>
                </TableCell>
                {!localMode && (
                  <TableCell>
                    <Text size="sm" truncate>{p.trashedBy ?? 'Unknown'}</Text>
                  </TableCell>
                )}
                {canEdit && (
                  <TableCell align="end">
                    <Row gap={1.5} justify="end">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void onRestore([p])}
                      >
                        {busy ? 'Restoring…' : 'Restore'}
                      </Button>
                      <ActionMenu
                        label={`More actions for ${p.name}`}
                        actions={[
                          {
                            label: 'Delete for good',
                            danger: true,
                            onSelect: () => setDeleting([p]),
                          },
                        ]}
                      />
                    </Row>
                  </TableCell>
                )}
              </TableRow>
            )
          })}
        </Table>
      )}

      {deleting && (
        <DeleteForGoodDialog
          projects={deleting}
          onClose={() => setDeleting(null)}
          onDone={() => {
            setDeleting(null)
            setPicked(new Set())
          }}
        />
      )}
    </Stack>
  )
}

function DeleteForGoodDialog({
  projects,
  onClose,
  onDone,
}: {
  projects: TrashedProjectItem[]
  onClose: () => void
  onDone: () => void
}) {
  const deleteForever = useMutation(api.trash.deleteForever)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const one = projects.length === 1

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      await deleteForever({ projectIds: projects.map((p) => p._id) })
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
      title={`Delete ${projectCount(projects.length)} for good`}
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
          {one
            ? 'This project, its saved versions and comments will be deleted from Statecraft and from every synced computer. You cannot undo this.'
            : 'These projects, their saved versions and comments will be deleted from Statecraft and from every synced computer. You cannot undo this.'}
        </Text>
        <Stack as="ul" gap={1} maxHeight={200} scroll>
          {projects.map((p) => (
            <Text as="li" size="sm" key={p._id}>{p.name}</Text>
          ))}
        </Stack>
        {failed && (
          <Callout
            tone="error"
            size="sm"
            title={`The ${one ? 'project was' : 'projects were'} not deleted. Try again.`}
          />
        )}
      </Stack>
    </Modal>
  )
}
