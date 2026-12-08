import React, { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { RepoCombobox } from '../github/RepoCombobox';
import { useGithubRepoAccess } from '../github/useGithubRepoAccess';
import { GithubAccessNotice } from '../github/GithubAccessNotice';
import { GitHostSourceFields, toGitRepoSource } from '../git/GitHostSourceFields';
import { SelectedSourceBar, SourceConnectPanel } from '../git/SelectedSourceBar';
import { useImportSources, type ImportSource } from '../git/importSources';
import { RefField, type RefFieldSource } from '../git/RefField';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { InlineAnthropicKeyGate } from '../account/InlineAnthropicKeyGate';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { pickImportFolder, startFolderImportServe } from '../../lib/folderImport';
import { Button, Card, Field, FieldLabel, PageHeader, Row, SegmentedControl, Stack, Text } from '../../ui';
import { FolderPath } from '../../ui/FirstUse/FirstUse';
import { ReadOnlyNote } from '../imports/ReadOnlyNote';

// Basename of a macOS/Unix path, for a friendly folder label.
function pathBasename(p: string): string {
  const parts = p.replace(/\/+$/, '').split('/');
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

  // 'gitlab' and 'git' (issue #207) are both any-HTTPS-host credentials, and
  // both submit as `repoSource.kind: 'git'` — they differ only in which
  // connections they offer. Unlike 'folder' they work on the web, since the
  // clone runs on the Fly worker.
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const { gitlabConnections, otherConnections } = useImportSources();
  const [gitConnectionId, setGitConnectionId] = useState('');
  const [gitRepoPath, setGitRepoPath] = useState('');
  const activeGitConnections = source === 'gitlab' ? gitlabConnections : otherConnections;

  const [repoSpec, setRepoSpec] = useState('');
  const [ref, setRef] = useState('');
  // `auto` lets the agent detect. The control also offers explicit react/vue
  // for users who'd rather skip the detection round-trip.
  const [frameworkHint, setFrameworkHint] = useState<'auto' | 'react' | 'vue'>('auto');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, setError, clearError } = useErrorState();

  // GitHub App install or GitHub token, whichever covers the typed owner.
  const gh = useGithubRepoAccess(repoSpec);
  const installLoading = gh.loading;


  // Which repo the branch picker should list refs for.
  const refSource: RefFieldSource | null =
    source === 'github'
      ? repoSpec.trim()
        ? { kind: 'github', repo: repoSpec.trim() }
        : null
      : source === 'folder'
        ? null
        : gitRepoPath.trim() && activeGitConnections.length > 0
          ? {
              kind: 'git',
              host: (activeGitConnections.find((c) => c.id === gitConnectionId) ??
                activeGitConnections[0]).host,
              repoPath: gitRepoPath.trim(),
              connectionId: (activeGitConnections.find((c) => c.id === gitConnectionId) ??
                activeGitConnections[0]).id,
            }
          : null;

  // Switching between GitLab and another host leaves a path that belongs to
  // neither. Clearing beats carrying it across, which would submit a real path
  // against the wrong credential.
  useEffect(() => {
    setGitRepoPath('');
    setRef('');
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
        // ONLY place the path is used — it never reaches Convex.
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

    // Both connected-host sources land here. The UI tells GitLab apart from the
    // rest because our support for it is genuinely deeper; `repoSource` does
    // not, and deliberately — see `.claude/docs/git-hosts.md`.
    if (source === 'git' || source === 'gitlab') {
      const picked = toGitRepoSource(activeGitConnections, gitConnectionId, gitRepoPath);
      if (!picked) return;
      setSubmitting(true);
      try {
        const { runId } = await create({
          workspaceId,
          repoSource: {
            kind: 'git',
            host: picked.host,
            repoPath: picked.repoPath,
            connectionId: picked.connectionId,
            ref: ref.trim() || undefined,
          },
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
      return;
    }

    const repoTrim = repoSpec.trim();
    if (!repoTrim) return;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(repoTrim)) {
      setError({
        code: 'VALIDATION',
        title: 'Check the repo',
        message: 'Repo must be in "owner/name" form (e.g. shadcn-ui/ui).',
      });
      return;
    }
    setSubmitting(true);
    try {
      const { runId } = await create({
        workspaceId,
        repoSource: {
          kind: 'github',
          repo: repoTrim,
          ref: ref.trim() || undefined,
        },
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
    (source === 'github'
      ? installLoading || !repoSpec.trim()
      : source === 'folder'
        ? !folderPath
        : !gitConnectionId || !gitRepoPath.trim());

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

        {source === 'github' && gh.connectHint && (
          <GithubAccessNotice
            hint={gh.connectHint}
            repoOwner={gh.repoOwner}
            noAccessYet={!!gh.installations && gh.installations.length === 0}
          />
        )}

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
            {(source === 'git' || source === 'gitlab') && activeGitConnections.length > 0 ? (
              <GitHostSourceFields
                connections={activeGitConnections}
                connectionId={gitConnectionId}
                onConnectionIdChange={setGitConnectionId}
                repoPath={gitRepoPath}
                onRepoPathChange={setGitRepoPath}
                size="lg"
              />
            ) : null}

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
                <Text as="div" size="xs" tone="secondary" lineHeight="normal">
                  The folder path stays on this computer. Only the folder name is saved
                  with the import. Statecraft does not read secrets (<code>.env</code>,
                  keys, <code>.git/</code>) or gitignored files. It reads files when the
                  import needs them, so keep Statecraft running until the import finishes.
                </Text>
              </Stack>
            )}

            {source === 'github' && (
              <Field label="Repository" labelStyle="sentence">
                <RepoCombobox
                  value={repoSpec}
                  onChange={setRepoSpec}
                  size="lg"
                  ghReady={gh.pickerReady}
                  repos={gh.filteredRepos}
                  totalCount={gh.repos?.length ?? 0}
                  loading={gh.reposLoading}
                  error={gh.reposError}
                  manageRepoAccessUrl={gh.manageUrl}
                />
              </Field>
            )}

            {/* Branch, for every remote source rather than just GitHub — the submit
                path was already sending `ref` on the git arm while the input only
                rendered on the GitHub one. */}
            {refSource && <RefField source={refSource} value={ref} onChange={setRef} size="lg" />}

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
