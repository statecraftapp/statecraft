import { useState } from 'react';
import { useMutation } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { useErrorState } from '../../hooks/useErrorState';
import { useWorkspaceRole } from '../../hooks/useWorkspaceRole';
import { Button, Row, Stack, Text } from '../../ui';
import { ErrorBanner } from '../ErrorBanner';
import { FirstUseShell } from './FirstUseShell';

/** The way into Statecraft for someone with no components to import yet. */
export function StartWithPlainHtml({
  workspaceId,
  onBack,
  onInstalled,
}: {
  workspaceId: Id<'workspaces'>;
  onBack: () => void;
  onInstalled: () => void;
}) {
  const ensurePlainHtml = useMutation(api.designSystemGallery.ensurePlainHtml);
  const readOnly = useWorkspaceRole(workspaceId) === 'viewer';
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const start = async () => {
    setBusy(true);
    clearError();
    try {
      await ensurePlainHtml({ workspaceId });
      onInstalled();
    } catch (e) {
      handleError(e, 'Could not add Plain HTML');
      setBusy(false);
    }
  };

  return (
    <FirstUseShell
      heading="Start with plain HTML"
      lede="Build screens from standard HTML elements. You can import your own components later."
      onBack={onBack}
    >
      <Stack gap={4}>
        <Row>
          <Button variant="primary" onClick={() => void start()} disabled={busy || readOnly}>
            {busy ? 'Starting…' : 'Start now'}
          </Button>
        </Row>
        {readOnly ? (
          <Text size="xs" tone="secondary">
            You need to be an editor of this workspace to do this.
          </Text>
        ) : null}
        {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
      </Stack>
    </FirstUseShell>
  );
}
