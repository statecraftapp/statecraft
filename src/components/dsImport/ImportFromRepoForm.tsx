import React, { useEffect, useState } from 'react';
import { useMutation } from '../../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { RepoUrlFields } from '../git/RepoUrlFields';
import { EMPTY_REPO_URL, isRepoUrl } from '../git/repoUrl';
import { SelectedSourceBar, SourceConnectPanel } from '../git/SelectedSourceBar';
import { useImportSources, type ImportSource } from '../git/importSources';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { InlineAnthropicKeyGate } from '../account/InlineAnthropicKeyGate';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { pickImportFolder, startFolderImportServe } from '../../lib/folderImport';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { Button, Card, FieldLabel, PageHeader, Row, SegmentedControl, Stack, Text } from '../../ui';
import { FolderPath } from '../../ui/FirstUse/FirstUse';
import { ReadOnlyNote } from '../imports/ReadOnlyNote';

// Basename of a POSIX or Windows path, for a friendly folder label.
function pathBasename(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]+/);
  return parts[parts.length - 1] || p;
}

interface Props {
  workspaceId: Id<'workspaces'>;
  /**
   * Which source this form is configuring — chosen in the menu on the button
   * that opened this page, and carried in `?source`. See
   * `git/ImportSourceMenu.tsx` for why the form doesn't pick it.
   */
  source: ImportSource;
  onSourceChange: (source: ImportSource) => void;
  onCancel: () => void;
}

/**
 * Form for kicking off a brownfield design-system-import run. Parallels
 * `src/components/journeyImport/ImportFromRepoForm.tsx` but produces a fresh
 * DS row (not a project) and has no DS picker.
 *
 * Mode picker is intentionally absent — DS import is always single-shot per
 * repo. The user can optionally pre-pick the framework; when blank the agent
 * detects from package.json + file extensions.
 */
export function ImportFromRepoForm({ workspaceId, source, onSourceChange, onCancel }: Props) {
  const create = useMutation(api.designSystemImports.create);
  const { loading: keyLoading, ready: keyReady } = useAnthropicKeyReady();
  const navigate = useNavigate();

  // GitHub, GitLab and other hosts all take the repository's full address.
  // The server parses it and uses the person's credential for that host.
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const { gitlabConnections, otherConnections } = useImportSources();
  const activeGitConnections = source === 'gitlab' ? gitlabConnections : otherConnections;
  const [repo, setRepo] = useState(EMPTY_REPO_URL);
  // `auto` lets the agent detect. The control also offers explicit react/vue
  // for users who'd rather skip the detection round-trip.
  const [frameworkHint, setFrameworkHint] = useState<'auto' | 'react' | 'vue'>('auto');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, setError, clearError } = useErrorState();

  useEffect(() => {
    setRepo(EMPTY_REPO_URL);
  }, [source]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearError();

    if (source === 'folder') {
      // Folder import (issue #223): create a `kind:'folder'` run (no GitHub, no
      // path sent to us), then ask the local daemon to serve the chosen folder's
      // files to the worker over the relay.
      if (!folderPath) return;
      setSubmitting(true);
      try {
        const { runId } = await create({
          workspaceId,
          repoSource: { kind: 'folder', label: pathBasename(folderPath) },
          frameworkHint: frameworkHint === 'auto' ? undefined : frameworkHint,
        });
        // Hand the run id + local path to the daemon over Tauri IPC. This is the
        // ONLY place the path is used — it never reaches Backend.
        await startFolderImportServe({ runId, runKind: 'designSystem', path: folderPath });
        navigate({
          to: '/w/$workspaceId/design-system-import/$runId',
          params: { workspaceId, runId },
        });
      } catch (err) {
        handleError(err, 'Failed to start folder import');
        setSubmitting(false);
      }
      return;
    }

    if (!isRepoUrl(repo.url)) {
      setError({
        code: 'VALIDATION',
        title: 'Check the repository',
        message: 'Enter the full address, for example https://github.com/acme/ui.',
      });
      return;
    }
    setSubmitting(true);
    try {
      const { runId } = await create({
        workspaceId,
        repoUrl: { url: repo.url.trim(), branch: repo.branch.trim() || undefined },
        frameworkHint: frameworkHint === 'auto' ? undefined : frameworkHint,
      });
      navigate({
        to: '/w/$workspaceId/design-system-import/$runId',
        params: { workspaceId, runId },
      });
    } catch (err) {
      handleError(err, 'Failed to start import');
      setSubmitting(false);
    }
  };

  const submitDisabled =
    submitting ||
    keyLoading ||
    !keyReady ||
    (source === 'folder' ? !folderPath : !isRepoUrl(repo.url));

  return (
    <Stack align="center">
      <Stack as="form" onSubmit={handleSubmit} gap={7} width="100%" maxWidth={680}>
        {/* Matches ImportSourceLanding's header, so the page does not shift when
            a source is picked. */}
        <PageHeader
          title="Import a design system"
          description="An agent reads your code, works out the bundle entry, install and styling, and lists your components. You review the result and publish."
          spaceBelow={0}
        />

        <SelectedSourceBar source={source} onChange={onSourceChange} />

        <InlineAnthropicKeyGate workspaceId={workspaceId} />

        {(source === 'git' || source === 'gitlab') && activeGitConnections.length === 0 ? (
          <SourceConnectPanel source={source} />
        ) : null}

        <Card
          tone="raised"
          padding={5}
          footer={
            <>
              <span aria-hidden />
              <Row gap={2} noShrink>
                <Button onClick={onCancel}>Cancel</Button>
                <Button type="submit" variant="primary" disabled={submitDisabled}>
                  {submitting ? 'Starting…' : 'Start import'}
                </Button>
              </Row>
            </>
          }
        >
          <Stack gap={5.5}>
            {source !== 'folder' ? <RepoUrlFields value={repo} onChange={setRepo} /> : null}

            {source === 'folder' && (
              <Stack gap={1.5}>
                <FieldLabel labelStyle="sentence">Folder</FieldLabel>
                <Row gap={3} wrap>
                  <Button
                    onClick={async () => {
                      const picked = await pickImportFolder();
                      if (picked) setFolderPath(picked);
                    }}
                  >
                    {folderPath ? 'Change folder…' : 'Choose folder…'}
                  </Button>
                  {folderPath && <FolderPath>{folderPath}</FolderPath>}
                </Row>
                {runtimeConfig().localMode ? null : (
                  <Text as="div" size="xs" tone="secondary" lineHeight="normal">
                    The folder path stays on this computer. Only the folder name is saved
                    with the import. Statecraft does not read secrets (<code>.env</code>,
                    keys, <code>.git/</code>) or gitignored files. It reads files when the
                    import needs them, so keep Statecraft running until the import finishes.
                  </Text>
                )}
              </Stack>
            )}

            <Stack gap={1.5}>
              <FieldLabel labelStyle="sentence">Framework</FieldLabel>
              <Row>
                <SegmentedControl
                  label="Framework"
                  value={frameworkHint}
                  onChange={setFrameworkHint}
                  options={[
                    { value: 'auto', label: 'Detect' },
                    { value: 'react', label: 'React' },
                    { value: 'vue', label: 'Vue' },
                  ]}
                />
              </Row>
              <Text as="div" size="xs" tone="secondary">
                The agent reads package.json if you leave this on Detect.
              </Text>
            </Stack>

            {error && <ErrorBanner error={error} onDismiss={clearError} />}
          </Stack>
        </Card>

        <ReadOnlyNote folder={source === 'folder'} />
      </Stack>
    </Stack>
  );
}
