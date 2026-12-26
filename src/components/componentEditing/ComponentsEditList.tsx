// Editing affordances overlaid onto the design system's declared catalog.
// `componentEdits.listForDesignSystem` returns only components with pending
// edits (avoiding YAML parsing in a Backend query), giving a two-state model:
// absent → Edit (spawns project/agent, confirm first), present → Open.

import { useState } from 'react'
import { useMutation, useQuery } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import { useErrorState } from '../../hooks/useErrorState'
import { folderImportPlace } from '../../lib/folderImport'
import { runtimeConfig } from '../../lib/runtimeConfig'
import { ErrorBanner } from '../ErrorBanner'
import { Button, Modal, Stack, Text } from '../../ui'
import { useComponentEditing, useFolderReadiness } from './useComponentEditing'
import type { RepoSourceKind } from '../../types';

export function ComponentEditControl({
  workspaceId,
  designSystemId,
  componentName,
  componentLabel,
  repoSourceKind,
  editable,
  fromPackage,
}: {
  workspaceId: Id<'workspaces'>
  designSystemId: Id<'designSystems'>
  /** The component's name in the code. The source search uses it. */
  componentName: string
  /** The catalog label, shown in the confirmation. Defaults to the name. */
  componentLabel?: string
  repoSourceKind: RepoSourceKind | undefined
  /** False for built-in / gallery systems, which have no reachable source. */
  editable: boolean
  /** The npm package the component comes from. Its source is not in the
   * repository, so there is nothing to edit. */
  fromPackage?: string
}) {
  const edits = useQuery(api.componentEdits.listForDesignSystem, { designSystemId })
  const { startEditing, busyComponent, usesCatalogEdit } = useComponentEditing({
    workspaceId,
    designSystemId,
    repoSourceKind,
  })
  const readiness = useFolderReadiness({ designSystemId, repoSourceKind })
  const [confirming, setConfirming] = useState(false)
  const err = useErrorState()

  if (!editable) return null

  if (fromPackage) {
    return (
      <Text
        size="xs"
        tone="secondary"
        title={`${componentName} comes from the npm package ${fromPackage}. Its source is not in this repository, so Statecraft cannot edit it.`}
      >
        From {fromPackage}
      </Text>
    )
  }

  const pending = edits?.find((e) => e.componentName === componentName)
  const busy = busyComponent === componentName

  // A folder-served system on a team server, where no local stack or desktop
  // app is serving files. Say which thing is missing rather than offering an
  // Edit that could only fail to connect.
  if (readiness?.kind === 'needs-desktop') {
    return (
      <Text
        size="xs"
        tone="secondary"
        title="This design system's source lives in a local folder. Open the desktop app or run statecraft component edit on the computer that has this folder."
      >
        Local only
      </Text>
    )
  }

  const run = async () => {
    err.clearError()
    try {
      await startEditing(componentName)
    } catch (e) {
      err.handleError(e, 'Could not start editing')
    } finally {
      setConfirming(false)
    }
  }

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() => {
          // Opening a colleague's in-progress edit or opening directly from the
          // catalog without a worker run spends nothing, so skip the worker cost
          // confirmation dialog.
          if (pending || usesCatalogEdit) void run()
          else setConfirming(true)
        }}
      >
        {busy
          ? '…'
          : pending
            ? 'Open'
            : !usesCatalogEdit && readiness?.kind === 'needs-folder'
              ? 'Locate folder…'
              : 'Edit'}
      </Button>
      {confirming && (
        <ComponentEditConfirm
          componentName={componentLabel ?? componentName}
          repoSourceKind={repoSourceKind}
          folderLabel={readiness?.kind === 'ready' ? readiness.label : undefined}
          needsFolder={readiness?.kind === 'needs-folder'}
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={run}
        />
      )}
      {err.error && <ErrorBanner error={err.error} onDismiss={err.clearError} />}
    </>
  )
}

/**
 * Pressing Edit opens a confirmation stating what will happen and its cost
 * (and for folder-served systems, the local-folder constraint) before starting
 * an agent run.
 */
function ComponentEditConfirm({
  componentName,
  repoSourceKind,
  folderLabel,
  needsFolder,
  busy,
  onCancel,
  onConfirm,
}: {
  componentName: string
  repoSourceKind: RepoSourceKind | undefined
  folderLabel?: string
  needsFolder: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const isFolder = repoSourceKind === 'folder'
  return (
    <Modal
      title={`Edit ${componentName}`}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onConfirm} disabled={busy}>
            {busy ? 'Starting…' : 'Edit component'}
          </Button>
        </>
      }
    >
      <Stack gap={3}>
        <Text as="p" size="sm">
          Statecraft will read {componentName}&rsquo;s real source and rebuild it as editable
          frames — one per meaningful variant — on its own canvas. Your edits stay as
          <strong> pending changes</strong> against this design system until you hand them off.
        </Text>
        <Text as="p" size="sm">
          {runtimeConfig().localMode
            ? 'This runs an agent. Reopening a component that is already being edited does not.'
            : 'This runs an agent. Opening a component someone is already editing does not.'}
        </Text>
        {isFolder && (
          <Text as="p" size="sm" tone="secondary">
            {needsFolder
              ? `This design system was imported from a local folder. You’ll be asked to point Statecraft at it once — the path stays on ${folderImportPlace()}.`
              : `Reading from ${folderLabel ?? 'your local folder'} on ${folderImportPlace()}. Keep Statecraft running while it runs.`}
          </Text>
        )}
      </Stack>
    </Modal>
  )
}

/**
 * Drop pending edits for one component and return it to Live. Edits are
 * workspace-shared, so `describeRevertImpact` supplies impact counts for
 * confirmation.
 */
export function RevertToLiveButton({
  designSystemId,
  componentName,
}: {
  designSystemId: Id<'designSystems'>
  componentName: string
}) {
  const impact = useQuery(api.componentEdits.describeRevertImpact, {
    designSystemId,
    componentName,
  })
  // `describeRevertImpact` answers for a whole system or one component; we
  // asked for one, so take the single row rather than assuming a flat shape.
  const target = impact?.components.find((c) => c.componentName === componentName)
  const revert = useMutation(api.componentEdits.revertToLive)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const err = useErrorState()

  const run = async () => {
    setBusy(true)
    err.clearError()
    try {
      await revert({ designSystemId, componentName })
      setConfirming(false)
    } catch (e) {
      err.handleError(e, 'Revert failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
        Revert to Live
      </Button>
      {confirming && (
        <Modal
          title={`Revert ${componentName} to Live?`}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="danger" onClick={run} disabled={busy}>
                {busy ? 'Reverting…' : 'Revert to Live'}
              </Button>
            </>
          }
        >
          <Stack gap={3}>
            <Text as="p" size="sm">
              This drops the pending edits to {componentName} and deletes its editing project.
              {runtimeConfig().localMode
                ? null
                : ' Pending edits are shared, so everyone in this workspace sees the change.'}
            </Text>
            {/* Comments live in the Yjs doc (which Backend queries must not
                materialize), so mention them without counting. */}
            {target && (
              <Text as="p" size="sm" tone="secondary">
                {target.frameCount} frame{target.frameCount === 1 ? '' : 's'},{' '}
                {target.versionCount} saved version{target.versionCount === 1 ? '' : 's'} and any
                comments left on them will be discarded.
              </Text>
            )}
            {err.error && <ErrorBanner error={err.error} onDismiss={err.clearError} />}
          </Stack>
        </Modal>
      )}
    </>
  )
}
