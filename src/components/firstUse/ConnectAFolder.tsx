import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { InlineAnthropicKeyGate } from '../account/InlineAnthropicKeyGate';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { pickImportFolder, startFolderImportServe } from '../../lib/folderImport';
import { canManageLocalMachine } from '../../lib/localMachine';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { FirstUseShell } from './FirstUseShell';
import { Button, Card, Row, Stack, Text } from '../../ui';
import { FolderPath } from '../../ui/FirstUse/FirstUse';

// Basename of a POSIX or Windows path, for a friendly folder label. The real
// path is never sent to Statecraft — only this label is stored on the run row.
function pathBasename(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]+/);
  return parts[parts.length - 1] || p;
}

/**
 * The zero-permission door: no OAuth, no org owner, no redirect boundary to
 * lose anyone at. Shown wherever `canImportFolder()` holds: the desktop app, and a
 * browser on one machine. A team server's editor gets `FolderFromTheTerminal` instead.
 *
 * The privacy paragraph is the product's own copy from the import form,
 * transcribed rather than rewritten. Local mode leaves it out: everything runs
 * on this computer, so nothing is sent anywhere and the paragraph does not apply.
 */
export function ConnectAFolder({
  workspaceId,
  onBack,
  onUsePlainHtml,
  onStarted,
}: {
  workspaceId: Id<'workspaces'>;
  onBack: () => void;
  onUsePlainHtml?: () => void;
  onStarted: (runId: string) => void;
}) {
  const create = useMutation(api.designSystemImports.create);
  const { loading: keyLoading, ready: keyReady } = useAnthropicKeyReady();
  const { error, handleError, setError, clearError } = useErrorState();
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const localMachineAvailable = canManageLocalMachine();

  const choose = async () => {
    const picked = await pickImportFolder();
    if (picked) {
      clearError();
      setFolderPath(picked);
    }
  };

  const submit = async () => {
    if (submitting) return;
    if (!folderPath) {
      setError({
        code: 'VALIDATION',
        title: 'Choose a folder',
        message: 'Pick the folder your components are in.',
      });
      return;
    }
    setSubmitting(true);
    clearError();
    try {
      const { runId } = await create({
        workspaceId,
        repoSource: { kind: 'folder', label: pathBasename(folderPath) },
      });
      // `runKind` defaults to 'journey' in the bridge — a design-system import
      // that omits it is served as the wrong kind and never finds its files.
      await startFolderImportServe({
        runId,
        runKind: 'designSystem',
        path: folderPath,
      });
      onStarted(runId);
    } catch (err) {
      handleError(err, "Could not start the import");
      setSubmitting(false);
    }
  };

  return (
    <FirstUseShell
      heading="Choose the folder your components are in"
      lede="Point at the repository root, or at the package the library lives in."
      onBack={onBack}
    >
      <Stack gap={6}>
        <Stack gap={3}>
          <Row gap={3} wrap>
            <Button onClick={() => void choose()}>
              {folderPath ? 'Change folder…' : 'Choose folder…'}
            </Button>
            {folderPath ? <FolderPath>{folderPath}</FolderPath> : null}
          </Row>

          {runtimeConfig().localMode ? null : (
            <Card tone="outline" padding={4} paddingX={4.5}>
              <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
                The folder path stays on this computer. Only the folder name is saved
                with the import. Statecraft does not read secrets (.env, keys, .git/) or
                gitignored files. It reads files when the import needs them, so keep
                Statecraft running until the import finishes.
              </Text>
            </Card>
          )}
        </Stack>

        <InlineAnthropicKeyGate
          workspaceId={workspaceId}
          onUsePlainHtml={onUsePlainHtml}
        />

        <Stack gap={4}>
          {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
          <Row gap={3} wrap>
            <Button
              variant="primary"
              onClick={() => void submit()}
              disabled={submitting || keyLoading || !keyReady}
            >
              {submitting ? 'Starting…' : 'Start'}
            </Button>
            {keyReady && localMachineAvailable ? (
              <Button variant="ghost" size="sm" asChild>
                <Link
                  to="/w/$workspaceId/start"
                  params={{ workspaceId }}
                  search={{ view: 'manifest' }}
                >
                  Already have a statecraft.yaml?
                </Link>
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Stack>
    </FirstUseShell>
  );
}
