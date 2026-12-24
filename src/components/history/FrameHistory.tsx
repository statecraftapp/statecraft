import { useState } from 'react'
import { useMutation, useQuery } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { runtimeConfig } from '../../lib/runtimeConfig'
import { useProject } from '../../store/ProjectContext'
import { Button, Callout, CodeBlock, DetailsSection, Modal, Row, Stack, Text } from '../../ui'
import { conflictText, versionText, type FrameVersion } from './historyText'

type Version = FrameVersion & { _id: Id<'frameVersions'> }

const seenKey = (projectId: string) => `statecraft:frame-history-seen:${projectId}`

function readSeen(projectId: string): number {
  try {
    return Number(localStorage.getItem(seenKey(projectId))) || 0
  } catch {
    return 0
  }
}

/**
 * Says when a frame was changed in the app and in its file, and opens the
 * replaced changes of the selected frame. Draws nothing for a project without any.
 */
export function FrameHistory({ projectId }: { projectId: string }) {
  const versions = useQuery(api.frames.listVersions, { projectId })
  const { activeStateId } = useProject()
  const [seen, setSeen] = useState(() => readSeen(projectId))
  /** A frame ID, or `all`. */
  const [open, setOpen] = useState<string | null>(null)
  if (!versions || versions.length === 0) return null

  const conflict = conflictText(versions, seen)
  const dismiss = (newest: number) => {
    setSeen(newest)
    try {
      localStorage.setItem(seenKey(projectId), String(newest))
    } catch {
      // Storage is blocked. The notice returns when the page loads again.
    }
  }
  return (
    <>
      {conflict && (
        <Callout
          size="sm"
          tone="warning"
          role="status"
          title={conflict.title}
          note={conflict.note}
          actions={<Button size="sm" onClick={() => setOpen('all')}>View history</Button>}
          onDismiss={() => dismiss(conflict.newest)}
        />
      )}
      {versions.some((v) => v.frameId === activeStateId) && (
        <DetailsSection
          label="Frame history"
          action={
            <Button variant="ghost" size="sm" onClick={() => setOpen(activeStateId)}>
              View
            </Button>
          }
        />
      )}
      {open && (
        <HistoryDialog
          projectId={projectId as Id<'projects'>}
          versions={open === 'all' ? versions : versions.filter((v) => v.frameId === open)}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  )
}

function HistoryDialog({
  projectId,
  versions,
  onClose,
}: {
  projectId: Id<'projects'>
  versions: Version[]
  onClose: () => void
}) {
  const names = new Map(versions.map((v) => [v.frameId, v.name]))
  const [viewing, setViewing] = useState<string | null>(null)
  const [result, setResult] = useState<{ id: number; text: string; ok: boolean } | null>(null)
  const say = (text: string, ok: boolean) => setResult((last) => ({ id: (last?.id ?? 0) + 1, text, ok }))
  return (
    <Modal
      title={names.size === 1 ? `Replaced changes to "${versions[0]?.name}"` : 'Replaced changes'}
      onClose={onClose}
      width={640}
      align="top"
    >
      <Stack gap={4}>
        {result && (
          <Callout
            key={result.id}
            takesFocus
            size="sm"
            role={result.ok ? 'status' : 'alert'}
            tone={result.ok ? 'success' : 'error'}
            title={result.text}
          />
        )}
        {versions.map((v) => (
          <VersionRow
            key={v._id}
            projectId={projectId}
            version={v}
            showName={names.size > 1}
            open={viewing === v._id}
            onToggle={() => setViewing(viewing === v._id ? null : v._id)}
            onResult={say}
          />
        ))}
      </Stack>
    </Modal>
  )
}

function VersionRow({
  projectId,
  version,
  showName,
  open,
  onToggle,
  onResult,
}: {
  projectId: Id<'projects'>
  version: Version
  showName: boolean
  open: boolean
  onToggle: () => void
  onResult: (text: string, ok: boolean) => void
}) {
  const { projects, activeProjectId, framesInTrash, isReadOnly, updateStateCode } = useProject()
  const saveVersion = useMutation(api.frames.saveVersion)
  // Restore needs the code too, so it is there before the first click.
  const code = useQuery(api.frames.getVersion, { versionId: version._id })?.code
  const [busy, setBusy] = useState(false)
  const frame = projects
    .find((p) => p.id === activeProjectId)
    ?.states.find((s) => s.id === version.frameId)
  const inTrash = framesInTrash.some((f) => f.id === version.frameId)
  const text = versionText(version, runtimeConfig().localMode)

  const restore = async () => {
    if (busy || code === undefined) return
    setBusy(true)
    try {
      await saveVersion({ projectId, frameId: version.frameId })
      updateStateCode(version.frameId, code)
      onResult('Change restored. The change it replaced is in this list.', true)
    } catch (err) {
      console.error(err)
      onResult('The change was not restored. Try again.', false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Stack gap={2}>
      <Row justify="between" gap={3}>
        <Stack gap={0.5} minWidth={0}>
          {showName && <Text weight="medium">{version.name}</Text>}
          <Text size="sm">{text}</Text>
          {!frame && (
            <Text size="sm" tone="secondary">
              {inTrash ? 'This frame is in Trash.' : 'This frame was deleted.'}
            </Text>
          )}
        </Stack>
        <Row gap={2} noShrink>
          <Button size="sm" aria-expanded={open} aria-label={`${open ? 'Hide' : 'View'}: ${text}`} onClick={onToggle}>
            {open ? 'Hide' : 'View'}
          </Button>
          {frame && !isReadOnly && (
            <Button size="sm" aria-label={`Restore: ${text}`} disabled={code === undefined} onClick={() => void restore()}>
              {busy ? 'Restoring…' : 'Restore'}
            </Button>
          )}
        </Row>
      </Row>
      {open && code !== undefined && <CodeBlock size="sm" wrap maxHeight={320}>{code}</CodeBlock>}
    </Stack>
  )
}
