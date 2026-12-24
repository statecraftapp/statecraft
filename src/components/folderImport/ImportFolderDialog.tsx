import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import type { ImportedProject } from '../../lib/desktopTypes'
import { projectFolderImported } from '../../lib/localMachine'
import { useErrorState } from '../../hooks/useErrorState'
import { ErrorBanner } from '../ErrorBanner'
import { Button, Callout, Field, Input, Modal, Select, Stack, Text } from '../../ui'
import { count, nameSome } from './offeredFolders'

export interface ImportDone {
  projectId: Id<'projects'>
  name: string
}

export function ImportFolderDialog({
  workspaceId, path, project, designSystems, onClose, onDone,
}: {
  workspaceId: Id<'workspaces'>
  path: string
  project: ImportedProject
  designSystems: { _id: string; name: string; framework?: 'react' | 'vue' }[]
  onClose: () => void
  onDone: (done: ImportDone) => void
}) {
  const create = useMutation(api.projects.create)
  const [name, setName] = useState(project.name)
  const [designSystemId, setDesignSystemId] = useState('')
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const failure = useErrorState()
  const matching = designSystems.filter((d) => (d.framework ?? 'react') === project.framework)
  const framework = project.framework === 'vue' ? 'Vue' : 'React'

  const submit = async () => {
    setTried(true)
    if (busy || !name.trim() || !designSystemId) return
    setBusy(true)
    failure.clearError()
    try {
      const created = await create({
        workspaceId,
        name: name.trim(),
        goal: project.goal,
        description: project.description,
        designSystemId,
        body: project.body,
        framework: project.framework,
      })
      // The project exists now. If this fails, the folder is offered again.
      await projectFolderImported(path).catch((err) => {
        console.error('[app error] project folder imported', err)
      })
      onDone({ projectId: created._id, name: name.trim() })
    } catch (err) {
      failure.handleError(err, 'The project was not imported. Try again.')
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`Import "${project.name}"`}
      onClose={onClose}
      dismissable={!busy}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          {matching.length > 0 && (
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Importing…' : 'Import'}
            </Button>
          )}
        </>
      }
    >
      <Stack gap={4}>
        <Text as="p" size="sm" tone="secondary" breakAll>From {path}</Text>
        {failure.error && <ErrorBanner error={failure.error} onDismiss={failure.clearError} />}
        {project.missing.length > 0 && (
          <Callout
            tone="warning"
            size="sm"
            title={`${count(project.missing.length, 'frame file')} ${project.missing.length === 1 ? 'is' : 'are'} missing: ${nameSome(project.missing)}. ${project.frames === 1 ? 'The other frame' : `The other ${count(project.frames, 'frame')}`} will be imported.`}
          />
        )}
        {matching.length === 0 ? (
          <Callout
            tone="warning"
            size="sm"
            title={`This project uses ${framework}. Add a ${framework} design system, then import it.`}
            actions={
              <Button size="sm" asChild>
                <Link to="/w/$workspaceId/design-system-import/new" params={{ workspaceId }}>
                  Add a design system
                </Link>
              </Button>
            }
          />
        ) : (
          <>
            <Field label="Project name" error={tried && !name.trim() ? 'Enter a project name' : undefined}>
              <Input onPanel value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </Field>
            <Field
              label="Design system"
              error={tried && !designSystemId ? 'Select a design system' : undefined}
            >
              <Select
                onPanel
                value={designSystemId}
                onChange={(e) => setDesignSystemId(e.target.value)}
              >
                <option value="">Select a design system</option>
                {matching.map((d) => (
                  <option key={d._id} value={d._id}>{d.name}</option>
                ))}
              </Select>
            </Field>
            <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
              Frames, transitions, sticky notes and comments will be imported. Saved versions,
              images and frame positions will not.
            </Text>
          </>
        )}
      </Stack>
    </Modal>
  )
}
