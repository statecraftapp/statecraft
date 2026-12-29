import { useEffect, useState } from 'react'
import { Link, useParams } from '@tanstack/react-router'
import { useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility'
import { AppShell } from '../components/AppShell'
import { ImportFolderDialog, type ImportDone } from '../components/folderImport/ImportFolderDialog'
import { useProjectFolders } from '../components/folderImport/useProjectFolders'
import { useWorkspaceRole } from '../hooks/useWorkspaceRole'
import type { ImportedProject } from '../lib/desktopTypes'
import { canManageLocalMachine, pickImportFolder, readProjectFolder } from '../lib/localMachine'
import { formatRelativeTime } from '../lib/relativeTime'
import {
  Button, Callout, CopyField, Field, Page, PageHeader, Row, Select, Stack, Table, TableCell,
  TableRow, Text,
} from '../ui'

const COLUMNS = 'minmax(0, 1.4fr) minmax(0, 1fr) 0.5fr 0.8fr 90px'

/** Makes new projects from project folders on this computer. */
export function FolderImportRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/folder-import' })
  const wsId = workspaceId as Id<'workspaces'>
  const role = useWorkspaceRole(wsId)

  return (
    <AppShell
      chrome="detail"
      breadcrumb={[{ label: 'Projects', to: `/w/${workspaceId}` }, { label: 'Import project folders' }]}
    >
      <Stack scroll grow>
        <Page>
          <PageHeader
            title="Import project folders"
            description="Make a new project from a Statecraft project folder. The folder does not change."
          />
          {role === 'viewer' ? (
            <Callout tone="warning" title="You cannot import projects. Ask an editor to do this." />
          ) : canManageLocalMachine() ? (
            <Folders workspaceId={wsId} />
          ) : (
            <Command workspaceId={wsId} />
          )}
        </Page>
      </Stack>
    </AppShell>
  )
}

/** The design systems saved in the workspace, without previews. */
function useDesignSystemRows(workspaceId: Id<'workspaces'>) {
  return useQuery(api.designSystems.listSlimForWorkspace, { workspaceId })?.filter(isSelectableDesignSystem)
}

function message(err: unknown): string {
  return typeof err === 'string' ? err : err instanceof Error ? err.message : 'The folder cannot be read.'
}

function Folders({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const { all, offered, failed, outdatedApp, refresh } = useProjectFolders()
  const designSystems = useDesignSystemRows(workspaceId)
  const [picked, setPicked] = useState<{ path: string; project: ImportedProject } | null>(null)
  const [reading, setReading] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [done, setDone] = useState<ImportDone | null>(null)

  // Sync makes the new folder a moment after the import.
  const newFolder = done && all?.find((f) => f.linkedProjectId === done.projectId)?.path
  useEffect(() => {
    if (!done || newFolder) return
    const id = window.setInterval(refresh, 2000)
    const stop = window.setTimeout(() => window.clearInterval(id), 60_000)
    return () => {
      window.clearInterval(id)
      window.clearTimeout(stop)
    }
  }, [done, newFolder, refresh])

  // The buttons stay enabled while a folder is read. Disabling one would lose
  // the focus that the dialog gives back when it closes.
  const open = async (path: string) => {
    if (reading !== null) return
    setReading(path)
    setProblem(null)
    try {
      setPicked({ path, project: await readProjectFolder(path) })
    } catch (err) {
      setProblem(message(err))
    } finally {
      setReading(null)
    }
  }

  const chooseAnother = async () => {
    setProblem(null)
    try {
      const path = await pickImportFolder()
      if (path) await open(path)
    } catch (err) {
      setProblem(message(err))
    }
  }

  return (
    <Stack gap={6}>
      {done && (
        <Callout
          role="status"
          title={`"${done.name}" has been imported.`}
          note={
            newFolder
              ? `Its files are in ${newFolder}. You can delete the old folder.`
              : 'It has its own folder. You can delete the old one.'
          }
          actions={
            <Button asChild>
              <Link
                to="/w/$workspaceId/p/$projectId"
                params={{ workspaceId, projectId: done.projectId }}
              >
                Open project
              </Link>
            </Button>
          }
          onDismiss={() => setDone(null)}
        />
      )}
      {problem && <Callout tone="error" size="sm" title={problem} onDismiss={() => setProblem(null)} />}
      {failed && !all && outdatedApp && (
        <Callout
          tone="error"
          size="sm"
          title="Update the Statecraft desktop app to version 3 to import project folders."
        />
      )}
      {failed && !all && !outdatedApp && (
        <Callout
          tone="error"
          size="sm"
          title="The project folders on this computer cannot be listed."
          actions={<Button size="sm" onClick={refresh}>Try again</Button>}
        />
      )}
      {offered?.length === 0 && (
        <Text as="p" tone="secondary">There are no folders to import.</Text>
      )}
      {!!offered?.length && (
        <Table columns={COLUMNS} label="Project folders">
          <TableRow header>
            <TableCell header>Folder</TableCell>
            <TableCell header>Project</TableCell>
            <TableCell header>Frames</TableCell>
            <TableCell header>Last changed</TableCell>
            <TableCell header />
          </TableRow>
          {offered.map((f) => (
            <TableRow key={f.path}>
              <TableCell>
                <Stack gap={1}>
                  <Text size="sm" breakAll>{f.folder}</Text>
                  {f.problem && <Text size="xs" tone="error">{f.problem}</Text>}
                </Stack>
              </TableCell>
              <TableCell><Text size="sm" truncate>{f.name}</Text></TableCell>
              <TableCell><Text size="sm">{f.frames}</Text></TableCell>
              <TableCell>
                <Text size="sm" tone="secondary">{formatRelativeTime(f.lastChangedMs)}</Text>
              </TableCell>
              <TableCell align="end">
                <Button
                  size="sm"
                  aria-label={`Import ${f.folder}`}
                  onClick={() => void open(f.path)}
                >
                  {reading === f.path ? 'Reading…' : 'Import'}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </Table>
      )}
      <Row>
        <Button onClick={() => void chooseAnother()}>
          Choose another folder
        </Button>
      </Row>
      {picked && designSystems && (
        <ImportFolderDialog
          key={picked.path}
          workspaceId={workspaceId}
          path={picked.path}
          project={picked.project}
          designSystems={designSystems}
          onClose={() => setPicked(null)}
          onDone={(result) => {
            setPicked(null)
            setDone(result)
            refresh()
          }}
        />
      )}
    </Stack>
  )
}

/** The server cannot read this computer's files, so the command line does. */
function Command({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const workspaces = useQuery(api.workspaces.list, {})
  const rows = useDesignSystemRows(workspaceId)
  const [slug, setSlug] = useState('')
  const workspace = workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId
  const command = `statecraft project import ~/Statecraft/acme/checkout --workspace ${workspace} --design-system ${slug}`

  if (rows?.length === 0) {
    return (
      <Callout
        tone="warning"
        title="Add a design system, then import your project folders."
        actions={
          <Button asChild>
            <Link to="/w/$workspaceId/design-system-import/new" params={{ workspaceId }}>
              Add a design system
            </Link>
          </Button>
        }
      />
    )
  }
  return (
    <Stack gap={5} maxWidth={680}>
      <Text as="p" tone="secondary" lineHeight="relaxed">
        This server cannot read folders on your computer. Run a command in your terminal, or use
        the Statecraft desktop app.
      </Text>
      <Field label="Design system" hint="It must use the same framework as the project.">
        <Select value={slug} onChange={(e) => setSlug(e.target.value)}>
          <option value="">Select a design system</option>
          {rows?.map((d) => (
            <option key={d._id} value={d.slug}>
              {`${d.name} (${d.framework === 'vue' ? 'Vue' : 'React'})`}
            </option>
          ))}
        </Select>
      </Field>
      {slug && (
        <Stack gap={2}>
          <Text as="p" size="sm" tone="secondary">
            Change <Text mono>~/Statecraft/acme/checkout</Text> to your project folder, then run:
          </Text>
          <CopyField label="Import command" value={command} />
        </Stack>
      )}
    </Stack>
  )
}
