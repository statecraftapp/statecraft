// Confirmations for the two paid/destructive actions on the Preview card.
//
// Both exist for the same reason ComponentEditConfirm does: a preview build
// spends an agent run, and until now it fired on a single unguarded click —
// while the *cheaper* per-component edit right next to it asked first. The
// destructive side was inverted the same way: "Discard preview" threw away a
// paid artifact silently while "Revert to Live" confirmed.

import { folderImportPlace } from '../../lib/folderImport'
import { Button, Modal, Stack, Text } from '../../ui'
import type { RepoSourceKind } from '../../types';

export function PreviewBuildConfirm({
  componentNames,
  isRebuild,
  repoSourceKind,
  folderLabel,
  busy,
  onCancel,
  onConfirm,
}: {
  componentNames: string[]
  isRebuild: boolean
  repoSourceKind: RepoSourceKind | undefined
  folderLabel?: string
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const n = componentNames.length
  return (
    <Modal
      title={isRebuild ? 'Rebuild the preview?' : `Build a preview of ${n} component${n === 1 ? '' : 's'}?`}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onConfirm} disabled={busy}>
            {busy ? 'Starting…' : isRebuild ? 'Rebuild preview' : 'Build preview'}
          </Button>
        </>
      }
    >
      <Stack gap={3}>
        <Text as="p" size="sm">
          Statecraft applies your pending edits to a real copy of the repo, runs the
          repository&rsquo;s own typecheck and lint, then builds a bundle every project in this
          workspace can view instead of Live.
        </Text>
        {/* Naming them is the point of this dialog: "3 components" is not enough
            to decide whether this is the build you meant. */}
        <Text as="p" size="sm">
          Covering <strong>{componentNames.join(', ')}</strong>.
        </Text>
        <Text as="p" size="sm">
          This runs an agent. It will not rebuild on its
          own — edit a component afterwards and you&rsquo;ll need to build again.
        </Text>
        {isRebuild && (
          <Text as="p" size="sm" tone="secondary">
            The current preview stays in place until this one succeeds.
          </Text>
        )}
        {repoSourceKind === 'folder' && (
          <Text as="p" size="sm" tone="secondary">
            Reading from {folderLabel ?? 'your local folder'} on {folderImportPlace()}. Keep
            Statecraft running while it runs.
          </Text>
        )}
      </Stack>
    </Modal>
  )
}

export function DiscardPreviewConfirm({
  busy,
  onCancel,
  onConfirm,
}: {
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Modal
      title="Discard the preview?"
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          {/* Danger, matching Revert to Live: both destroy shared state. */}
          <Button variant="danger" onClick={onConfirm} disabled={busy}>
            {busy ? 'Discarding…' : 'Discard preview'}
          </Button>
        </>
      }
    >
      <Stack gap={3}>
        <Text as="p" size="sm">
          This deletes the built preview bundle. Any project currently viewing Preview falls back
          to Live.
        </Text>
        <Text as="p" size="sm">
          Your pending edits are <strong>not</strong> affected — but building the preview again
          costs another agent run.
        </Text>
      </Stack>
    </Modal>
  )
}
