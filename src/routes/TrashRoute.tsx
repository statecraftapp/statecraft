import { useState } from 'react'
import { useParams } from '@tanstack/react-router'
import { useMutation, useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import { AppShell } from '../components/AppShell'
import { useProjectFolders } from '../components/folderImport/useProjectFolders'
import { projectCount, restoreText, type TrashedProject } from '../components/trash/trashText'
import { canEditRole, useWorkspaceRole } from '../hooks/useWorkspaceRole'
import { formatDate } from '../lib/relativeTime'
import { runtimeConfig } from '../lib/runtimeConfig'
import {
  ActionMenu, Badge, Button, Callout, Checkbox, Modal, Page, PageHeader, Row, Stack, Table,
  TableCell, TableRow, Text,
} from '../ui'

type Item = TrashedProject & {
  _id: Id<'projects'>
  editsDesignSystem: Id<'designSystems'> | null
}

/** Projects that were deleted and can still be restored. */
export function TrashRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/trash' })
  const wsId = workspaceId as Id<'workspaces'>
  const projects = useQuery(api.trash.list, { workspaceId: wsId })
  const canEdit = canEditRole(useWorkspaceRole(wsId))

  return (
    <AppShell
      chrome="detail"
      breadcrumb={[{ label: 'Projects', to: `/w/${workspaceId}` }, { label: 'Trash' }]}
    >
      <Stack scroll grow>
        <Page>
          <PageHeader
            title="Trash"
            description="Projects stay here until you delete them for good."
          />
          {projects && <TrashList projects={projects} canEdit={canEdit} />}
        </Page>
      </Stack>
    </AppShell>
  )
}

function TrashList({ projects, canEdit }: { projects: Item[]; canEdit: boolean }) {
  const { localMode } = runtimeConfig()
  const restore = useMutation(api.trash.restore)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [restoring, setRestoring] = useState(false)
  const [deleting, setDeleting] = useState<Item[] | null>(null)
  const [notice, setNotice] = useState<{ id: number; text: string; tone: 'success' | 'warning' | 'error' } | null>(null)
  const say = (text: string, tone: 'success' | 'warning' | 'error') =>
    setNotice((last) => ({ id: (last?.id ?? 0) + 1, text, tone }))

  // Someone else may have restored or deleted a picked project.
  const selected = projects.filter((p) => picked.has(p._id))

  const onRestore = async (items: Item[]) => {
    if (restoring) return
    setRestoring(true)
    try {
      const { text, ok } = restoreText(await restore({ projectIds: items.map((p) => p._id) }))
      say(text, ok ? 'success' : 'warning')
      setPicked(new Set())
    } catch (err) {
      console.error(err)
      say(`The ${items.length === 1 ? 'project was' : 'projects were'} not restored. Try again.`, 'error')
    } finally {
      setRestoring(false)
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
    ...(canEdit ? ['32px'] : []),
  ].join(' ')

  return (
    <Stack gap={6}>
      {notice && (
        <Callout
          key={notice.id}
          takesFocus
          role={notice.tone === 'error' ? 'alert' : 'status'}
          tone={notice.tone}
          title={notice.text}
          onDismiss={() => setNotice(null)}
        />
      )}
      {selected.length > 0 && (
        <Row gap={3}>
          <Button variant="primary" onClick={() => void onRestore(selected)}>
            {restoring ? 'Restoring…' : `Restore ${projectCount(selected.length)}`}
          </Button>
          <Button onClick={() => setDeleting(selected)}>Delete {selected.length} for good</Button>
        </Row>
      )}
      {projects.length === 0 ? (
        <Text as="p" tone="secondary">There is nothing in Trash.</Text>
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
          {projects.map((p) => (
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
                <TableCell><Text size="sm" truncate>{p.trashedBy ?? 'Unknown'}</Text></TableCell>
              )}
              {canEdit && (
                <TableCell align="end">
                  <ActionMenu
                    label={`Actions for ${p.name}`}
                    actions={[
                      { label: 'Restore', onSelect: () => void onRestore([p]) },
                      { separator: true },
                      { label: 'Delete for good', danger: true, onSelect: () => setDeleting([p]) },
                    ]}
                  />
                </TableCell>
              )}
            </TableRow>
          ))}
        </Table>
      )}
      {deleting && (
        <DeleteForGoodDialog
          projects={deleting}
          onClose={() => setDeleting(null)}
          onDone={() => {
            say(`${projectCount(deleting.length)} deleted for good.`, 'success')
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
  projects: Item[]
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
