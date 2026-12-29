import React, { useEffect, useMemo, useState } from 'react';
import { useMutation } from '../../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { InlineAnthropicKeyGate } from '../account/InlineAnthropicKeyGate';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { RepoCombobox } from '../github/RepoCombobox';
import { useGithubRepoAccess } from '../github/useGithubRepoAccess';
import { GithubAccessNotice } from '../github/GithubAccessNotice';
import { GitHostSourceFields, toGitRepoSource } from '../git/GitHostSourceFields';
import { SelectedSourceBar, SourceConnectPanel } from '../git/SelectedSourceBar';
import { useImportSources, type ImportSource } from '../git/importSources';
import { RefField, type RefFieldSource } from '../git/RefField';
import { pickImportFolder, startFolderImportServe } from '../../lib/folderImport';
import { isSelectableDesignSystem } from '../../adapters/designSystemVisibility';
import {
  Button, Card, Field, FieldLabel, Icon, IconTile, PageHeader, Row, Select, Stack, Text,
  Textarea,
} from '../../ui';
import { FolderPath } from '../../ui/FirstUse/FirstUse';
import { OptionCard } from '../../ui/Run/OptionCard';
import { ReadOnlyNote } from '../imports/ReadOnlyNote';
import type { DesignSystemAdapter } from '../../types/designSystem';

// Basename of a POSIX or Windows path, for a friendly folder label.
function pathBasename(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]+/);
  return parts[parts.length - 1] || p;
}

interface Props {
  workspaceId: Id<'workspaces'>;
  /**
   * Which source this form is configuring. Chosen in the menu on the button
   * that opened this page and carried in `?source`. The form never picks it,
   * because step one moved into the button (see `git/ImportSourceMenu.tsx`).
   */
  source: ImportSource;
  onSourceChange: (source: ImportSource) => void;
  onCancel: () => void;
}

/**
 * Form for kicking off a brownfield journey-import run. Picks a design system
 * (the project's framework is inferred from it), then adds GitHub-specific
 * fields (repo owner/name, optional ref) and the journey description
 * (name + summary).
 *
 * Sits behind a GitHub App install gate: if no `githubInstallations` row
 * matches the repo's owning account, the form shows an "Install GitHub App"
 * CTA pointing at github.com/apps/<slug>/installations/new. The user picks
 * which account/org to install on; webhook handlers in backend/githubApp.ts
 * create the row when GitHub fires `installation.created`.
 */
export function ImportFromRepoForm({ workspaceId, source, onSourceChange, onCancel }: Props) {
  const { adapters } = useDesignSystem();
  const create = useMutation(api.journeyImports.create);
  const { loading: keyLoading, ready: keyReady } = useAnthropicKeyReady();
  const navigate = useNavigate();

  // 'gitlab' and 'git' (issue #207) are both any-HTTPS-host credentials, and
  // both submit as `repoSource.kind: 'git'`. They differ only in which
  // connections they offer. Unlike 'folder' they work on the web too, since the
  // clone happens on the Fly worker rather than the user's machine.
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const { gitlabConnections, otherConnections } = useImportSources();
  const [gitConnectionId, setGitConnectionId] = useState('');
  const [gitRepoPath, setGitRepoPath] = useState('');
  const activeGitConnections = source === 'gitlab' ? gitlabConnections : otherConnections;

  const [designSystemId, setDesignSystemId] = useState<string>('');
  const [repoSpec, setRepoSpec] = useState('');
  const [ref, setRef] = useState('');
  // 'survey' = let the agent enumerate candidate journeys and pick after;
  // 'targeted' = describe a single journey up front and skip the picker.
  const [mode, setMode] = useState<'survey' | 'targeted'>('survey');
  // A single "Describe the journey" textarea (the redesign dropped the separate
  // name field). Optional in survey mode; required in targeted, where the
  // backend-mandated journey name is derived from its first line.
  const [journeySummary, setJourneySummary] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, setError, clearError } = useErrorState();

  // PR-review ephemerals are workspace-scoped but don't belong in the
  // journey-import picker (they're per-PR snapshots, not pickable DSes).
  // See `backend/designSystems.ts::listForWorkspace`.
  const selectableAdapters = useMemo(
    () => adapters.filter(isSelectableDesignSystem),
    [adapters],
  );
  const userAdapters = selectableAdapters
    .filter((a) => !a.builtinKey)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const defaultAdapters = selectableAdapters
    .filter((a) => !!a.builtinKey)
    .sort((a, b) => a.name.localeCompare(b.name));

  // The project's framework (React/Vue) is inferred from the chosen design
  // system, since each DS is tagged react|vue. There is no separate framework
  // picker to keep in sync or accidentally mismatch.
  const selectedAdapter =
    selectableAdapters.find((a) => a.id === designSystemId) ?? null;
  const framework: 'react' | 'vue' =
    selectedAdapter?.framework === 'vue' ? 'vue' : 'react';

  // Never auto-select a design system. The picker starts unselected so the
  // user makes a deliberate choice; it is too easy to import against a
  // default-selected DS that isn't the right one. Defensively clear a
  // selection that's no longer available (e.g. the DS was deleted).
  React.useEffect(() => {
    if (designSystemId && !selectableAdapters.some((a) => a.id === designSystemId)) {
      setDesignSystemId('');
    }
  }, [selectableAdapters, designSystemId]);

  // GitHub App install or GitHub token, whichever covers the typed owner.
  const gh = useGithubRepoAccess(repoSpec);
  const installLoading = gh.loading;


  // Which repo the branch picker should list refs for. Null for the folder
  // source (nothing to ask) and while the repo field is still empty.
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
  // neither. Clear it, because carrying it across would submit a real path
  // against the wrong credential.
  useEffect(() => {
    setGitRepoPath('');
    setRef('');
  }, [source]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearError();
    const repoTrim = repoSpec.trim();
    const summaryTrim = journeySummary.trim();
    // The journey name the backend requires is derived from the description's
    // first line (the redesign has no separate name field).
    const firstLine = summaryTrim.split(/\n/)[0].trim();
    const nameTrim =
      (firstLine.length > 72 ? `${firstLine.slice(0, 72).trim()}…` : firstLine) ||
      'Imported journey';
    if (!designSystemId) return;
    if (mode === 'targeted' && !summaryTrim) return;

    const targetedJourney =
      mode === 'targeted' ? { name: nameTrim, summary: summaryTrim } : undefined;

    if (source === 'folder') {
      // Folder import (issue #223): create a `kind:'folder'` server-hosted run
      // (no GitHub, no path sent to us), then ask the local daemon to serve the
      // chosen folder's files to the worker over the relay.
      if (!folderPath) return;
      setSubmitting(true);
      try {
        const { runId } = await create({
          workspaceId,
          designSystemId: designSystemId as Id<'designSystems'>,
          framework,
          repoSource: { kind: 'folder', label: pathBasename(folderPath) },
          targetedJourney,
        });
        // Hand the run id + local path to the daemon over Tauri IPC. This is
        // the only place the path is used; it never reaches Backend.
        await startFolderImportServe({ runId, runKind: 'journey', path: folderPath });
        navigate({
          to: '/w/$workspaceId/journey-import/$runId',
          params: { workspaceId, runId },
        });
      } catch (err) {
        handleError(err, 'Failed to start folder import');
        setSubmitting(false);
      }
      return;
    }

    // Both connected-host sources land here. The UI tells GitLab apart from the
    // rest because our support for it is deeper. `repoSource` deliberately does
    // not: see `ARCHITECTURE.md` on why `kind` never grew a provider
    // field beside it.
    if (source === 'git' || source === 'gitlab') {
      const picked = toGitRepoSource(activeGitConnections, gitConnectionId, gitRepoPath);
      if (!picked) return;
      setSubmitting(true);
      try {
        const { runId } = await create({
          workspaceId,
          designSystemId: designSystemId as Id<'designSystems'>,
          framework,
          repoSource: {
            kind: 'git',
            host: picked.host,
            repoPath: picked.repoPath,
            connectionId: picked.connectionId,
            ref: ref.trim() || undefined,
          },
          targetedJourney,
        });
        navigate({
          to: '/w/$workspaceId/journey-import/$runId',
          params: { workspaceId, runId },
        });
      } catch (err) {
        handleError(err, 'Failed to start import');
        setSubmitting(false);
      }
      return;
    }

    // GitHub source.
    if (!repoTrim) return;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(repoTrim)) {
      setError({
        code: 'VALIDATION',
        title: 'Check the repo',
        message: 'Repo must be in "owner/name" form (e.g. vercel/next.js).',
      });
      return;
    }
    setSubmitting(true);
    try {
      const { runId } = await create({
        workspaceId,
        designSystemId: designSystemId as Id<'designSystems'>,
        framework,
        repoSource: {
          kind: 'github',
          repo: repoTrim,
          ref: ref.trim() || undefined,
        },
        // Survey mode: omit targetedJourney; the worker claims, transitions to
        // `surveying`, runs the survey loop, and lands in `awaiting_pick`.
        // Targeted: single-shot, agent skips survey and builds immediately.
        targetedJourney,
      });
      navigate({
        to: '/w/$workspaceId/journey-import/$runId',
        params: { workspaceId, runId },
      });
    } catch (err) {
      handleError(err, 'Failed to start import');
      setSubmitting(false);
    }
  };

  const targetedMissing = mode === 'targeted' && !journeySummary.trim();

  const submitDisabled =
    submitting ||
    keyLoading ||
    !keyReady ||
    (source === 'github' && installLoading) ||
    (source === 'github'
      ? !repoSpec.trim()
      : source === 'folder'
        ? !folderPath
        : !gitConnectionId || !gitRepoPath.trim()) ||
    targetedMissing ||
    !designSystemId ||
    selectableAdapters.length === 0;

  return (
    <Stack align="center">
      <Stack as="form" onSubmit={handleSubmit} gap={7} width="100%" maxWidth={680}>
        <PageHeader
          title="Import a journey"
          description="Point the agent at your code and it rebuilds a real user journey as an editable Statecraft project."
          spaceBelow={0}
        />

        <SelectedSourceBar source={source} onChange={onSourceChange} />

        <InlineAnthropicKeyGate workspaceId={workspaceId} offerManifestPaths={false} />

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
                  {submitting
                    ? 'Starting…'
                    : mode === 'survey'
                      ? source === 'folder'
                        ? 'Survey folder'
                        : 'Survey repo'
                      : 'Start import'}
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
                  placeholder="owner/name (e.g. acme/web)"
                  manageRepoAccessUrl={gh.manageUrl}
                />
              </Field>
            )}

            {/* Branch, for every remote source rather than just GitHub. It used to
                render only under the GitHub arm while the submit path went on sending
                `ref` for a git host too — so a GitLab import silently always took the
                default branch and the value was collected and dropped. */}
            {refSource && <RefField source={refSource} value={ref} onChange={setRef} size="lg" />}

            {/* design system — the project's framework is inferred from the choice */}
            <Field
              label="Design system"
              labelStyle="sentence"
              hint={
                selectedAdapter
                  ? `Imported as a ${framework === 'vue' ? 'Vue' : 'React'} project, because this design system is ${framework === 'vue' ? 'Vue' : 'React'}.`
                  : 'The project framework (React or Vue) is set by the design system you pick.'
              }
            >
              <Select
                size="lg"
                value={designSystemId}
                onChange={(e) => setDesignSystemId(e.target.value)}
                disabled={selectableAdapters.length === 0}
                face={
                  <DesignSystemFace
                    adapter={selectedAdapter}
                    empty={selectableAdapters.length === 0}
                  />
                }
              >
                {selectableAdapters.length === 0 ? (
                  <option value="">No design systems in this workspace</option>
                ) : (
                  <>
                    <option value="">Select a design system…</option>
                    {(['react', 'vue'] as const).map((fw) => {
                      // Group by framework; within a group show the user's own DSes
                      // first, then gallery defaults (each already sorted).
                      const items = [
                        ...userAdapters.filter((a) => (a.framework ?? 'react') === fw),
                        ...defaultAdapters.filter((a) => (a.framework ?? 'react') === fw),
                      ];
                      if (items.length === 0) return null;
                      return (
                        <optgroup key={fw} label={fw === 'vue' ? 'Vue' : 'React'}>
                          {items.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name} · {componentCount(a)}
                            </option>
                          ))}
                        </optgroup>
                      );
                    })}
                  </>
                )}
              </Select>
            </Field>

            {/* mode: survey vs targeted */}
            <Stack gap={1.5}>
              <FieldLabel labelStyle="sentence">Mode</FieldLabel>
              <Row gap={3} align="stretch" collapse role="radiogroup" aria-label="Mode">
                <ModeCard
                  active={mode === 'survey'}
                  onClick={() => setMode('survey')}
                  title="Survey first"
                  description="The agent proposes journeys. You pick which to import."
                />
                <ModeCard
                  active={mode === 'targeted'}
                  onClick={() => setMode('targeted')}
                  title="Targeted journey"
                  description="You describe one journey. The agent builds it straight away."
                />
              </Row>
            </Stack>

            {/* describe the journey — targeted mode only. In survey mode the agent
                enumerates candidate journeys itself, so this input isn't used. */}
            {mode === 'targeted' && (
              <Field
                label="Describe the journey"
                labelStyle="sentence"
                hint="The first line becomes the journey name."
              >
                <Textarea
                  size="lg"
                  value={journeySummary}
                  onChange={(e) => setJourneySummary(e.target.value)}
                  rows={3}
                  placeholder="e.g. The checkout flow: cart review, promo code, payment in place, and order confirmation."
                />
              </Field>
            )}

            {error && <ErrorBanner error={error} onDismiss={clearError} />}
          </Stack>
        </Card>

        <ReadOnlyNote folder={source === 'folder'} />
      </Stack>
    </Stack>
  );
}

/** "16 components", "1 component". */
function componentCount(adapter: DesignSystemAdapter): string {
  const n = adapter.components.length;
  return `${n} ${n === 1 ? 'component' : 'components'}`;
}

/** The closed design-system picker: a tile, the name, and its framework and size in grey. */
function DesignSystemFace({
  adapter,
  empty,
}: {
  adapter: DesignSystemAdapter | null;
  empty: boolean;
}) {
  if (!adapter) {
    return (
      <Text tone="tertiary" truncate>
        {empty ? 'No design systems in this workspace' : 'Select a design system…'}
      </Text>
    );
  }
  return (
    <>
      <IconTile size={24} tone="tint">
        <Icon name="layers" size={14} />
      </IconTile>
      <Text truncate>{adapter.name}</Text>
      <Text size="sm" tone="tertiary" truncate>
        {adapter.framework === 'vue' ? 'Vue' : 'React'} · {componentCount(adapter)}
      </Text>
    </>
  );
}

function ModeCard({
  active,
  onClick,
  title,
  description,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  description: string;
}) {
  return (
    <OptionCard selected={active} onSelect={onClick} indicator="radio" grow>
      <Stack gap={0.5}>
        <Text as="div" size="base" weight="medium">
          {title}
        </Text>
        <Text as="div" size="sm" tone="secondary" lineHeight="normal">
          {description}
        </Text>
      </Stack>
    </OptionCard>
  );
}
