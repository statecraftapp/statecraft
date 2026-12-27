import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { translateLocalError } from '../../utils/errorMessages';
import { McpCodingAgentsCard } from '../account/McpCodingAgentsCard';
import { LocalAgentImportRunBody } from '../firstUse/LocalAgentImportRunBody';
import { SelectedSourceBar } from '../git/SelectedSourceBar';
import { RepoUrlFields } from '../git/RepoUrlFields';
import { EMPTY_REPO_URL, isRepoUrl } from '../git/repoUrl';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  importSourceTrailing,
  useImportSources,
  type ImportSource,
} from '../git/importSources';
import {
  buildMcpImportOneLiner,
  cancelLocalAgentImport,
  getLocalAgentImport,
  pickImportFolder,
  startLocalAgentImport,
  type LocalAgentRunSnapshot,
  type McpClientStatus,
} from '../../lib/localMachine';
import { canImportFolder } from '../../lib/folderImport';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { folderFirst, folderSourceNote, serverImportMeta } from '../imports/modeCopy';
import {
  Button,
  CopyField,
  Disclosure,
  GroupedList,
  PageHeader,
  Row,
  Stack,
  Text,
} from '../../ui';
import { ChoiceRow } from '../../ui/FirstUse/FirstUse';

export function LocalAgentDsImportForm({
  workspaceId,
  source,
  onSourceChange,
  onPickServerSource,
  onCancel,
}: {
  workspaceId: Id<'workspaces'>;
  source?: ImportSource;
  onSourceChange: (source: ImportSource) => void;
  /** Run the import on the server instead of with a coding agent here. */
  onPickServerSource: (source: ImportSource) => void;
  onCancel: () => void;
}) {
  const navigate = useNavigate();
  const workspaces = useQuery(api.workspaces.list);
  const { rows } = useImportSources();
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<LocalAgentRunSnapshot | null>(null);
  const [liveSnap, setLiveSnap] = useState<LocalAgentRunSnapshot | null>(null);
  const { error, clearError, setError } = useErrorState();
  const [repo, setRepo] = useState(EMPTY_REPO_URL);
  const repoArg = isRepoUrl(repo.url)
    ? { url: repo.url.trim(), branch: repo.branch.trim() || undefined }
    : undefined;
  const [lastRepo, setLastRepo] = useState<typeof repoArg>(undefined);

  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const oneLiner = buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1, repoArg);
  const folderOneLiner = buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1);
  const isLocalOnly = runtimeConfig().localMode;

  const startWithFolder = async (clientId: string, folder: string) => {
    clearError();
    setBusyClientId(clientId);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        folder,
        workspaceRef,
        task: { kind: 'design_system_import' },
      });
      setActiveRun(snap);
      setLiveSnap(snap);
    } catch (e) {
      setError(translateLocalError(e, 'Could not start coding agent'));
    } finally {
      setBusyClientId(null);
    }
  };

  const startWithRepo = async (clientId: string, target: NonNullable<typeof repoArg>) => {
    clearError();
    setBusyClientId(clientId);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        workspaceRef,
        task: { kind: 'design_system_import', repoUrl: target.url, repoBranch: target.branch },
      });
      setLastRepo(target);
      setActiveRun(snap);
      setLiveSnap(snap);
    } catch (e) {
      setError(translateLocalError(e, 'Could not start coding agent'));
    } finally {
      setBusyClientId(null);
    }
  };

  const handlePickAndRun = async (client: McpClientStatus) => {
    clearError();
    setBusyClientId(client.id);
    try {
      const folder = await pickImportFolder();
      if (!folder) {
        setBusyClientId(null);
        return;
      }
      await startWithFolder(client.id, folder);
    } catch (e) {
      setError(translateLocalError(e, 'Could not start coding agent'));
      setBusyClientId(null);
    }
  };

  if (activeRun) {
    const current = liveSnap ?? activeRun;
    return (
      <Stack align="center">
        <Stack gap={6} width="100%" maxWidth={680}>
          <PageHeader
            title={
              current.state === 'succeeded'
                ? 'Components published'
                : current.state === 'failed'
                  ? 'Import stopped'
                  : current.state === 'cancelled'
                    ? 'Import cancelled'
                    : `Importing ${current.repoName}`
            }
            description={
              current.state === 'succeeded'
                ? 'Live component bundle published and registered for continuous local rebuilds.'
                : current.state === 'failed'
                  ? 'Review the error below, or try again.'
                  : current.state === 'cancelled'
                    ? 'Nothing was published to the workspace.'
                : current.phase === 'fetch'
                  ? `Fetching ${current.repoUrl ?? 'the repository'} to this computer. ${current.clientLabel} starts when it is done.`
                  : `${current.clientLabel} is reading the repository, writing statecraft.yaml and checking the build. You review the import in Statecraft before it is published.`
            }
            spaceBelow={0}
          />
          <LocalAgentImportRunBody
            initialSnapshot={activeRun}
            pollRun={getLocalAgentImport}
            cancelRun={cancelLocalAgentImport}
            onSnapshotChange={setLiveSnap}
            onBack={() => {
              setActiveRun(null);
              setLiveSnap(null);
            }}
            onRetry={(clientId, folder) =>
              void (lastRepo ? startWithRepo(clientId, lastRepo) : startWithFolder(clientId, folder))
            }
            succeededStatusText="Ready in Design systems."
            succeededActions={
              <Row gap={2}>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() =>
                    navigate({
                      to: '/w/$workspaceId/design-systems',
                      params: { workspaceId },
                    })
                  }
                >
                  Open Design systems
                </Button>
              </Row>
            }
          />
        </Stack>
      </Stack>
    );
  }

  const remoteRows = rows.filter((r) => r.source !== 'folder');
  const askFolderFirst = folderFirst(isLocalOnly, source);
  const folderImportAllowed = canImportFolder();

  const repoNoAgentsFallback = (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => onPickServerSource(source && source !== 'folder' ? source : 'github')}
    >
      {isLocalOnly
        ? 'Use an LLM API key or Ollama instead →'
        : 'Use an LLM API key instead →'}
    </Button>
  );

  const folderNoAgentsFallback = folderImportAllowed ? (
    <Button size="sm" variant="ghost" onClick={() => onPickServerSource('folder')}>
      {isLocalOnly
        ? 'Use an LLM API key or Ollama instead →'
        : 'Use an LLM API key instead →'}
    </Button>
  ) : undefined;

  const repoFields = (
    <>
      <RepoUrlFields value={repo} onChange={setRepo} />
      <McpCodingAgentsCard
        runActionLabel="Import"
        onPickAndRun={(client) => {
          if (!repoArg) {
            setError(translateLocalError(new Error('Enter the repository’s address first.'), 'Could not start coding agent'));
            return;
          }
          void startWithRepo(client.id, repoArg);
        }}
        busyClientId={busyClientId}
        noAgentsFallback={repoNoAgentsFallback}
      />
    </>
  );

  const folderFields = (
    <>
      <McpCodingAgentsCard
        onPickAndRun={(client) => void handlePickAndRun(client)}
        busyClientId={busyClientId}
        noAgentsFallback={folderNoAgentsFallback}
      />
      <Text size="xs" tone="secondary">
        Or ask inside the folder:
      </Text>
      <CopyField size="sm" label="Ask your coding agent" value={folderOneLiner} />
    </>
  );

  return (
    <Stack align="center">
      <Stack gap={6} width="100%" maxWidth={680}>
        <PageHeader
          title="Import a design system"
          description={
            askFolderFirst
              ? 'Choose the folder with your React or Vue components. A coding agent on this computer reads it and brings in its real components.'
              : 'Give the address of a React or Vue repository. A coding agent on this computer reads it and brings in its real components.'
          }
          spaceBelow={0}
        />

        {source ? <SelectedSourceBar source={source} onChange={onSourceChange} /> : null}

        {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

        {askFolderFirst ? (
          <>
            <Stack gap={3}>{folderFields}</Stack>
            <Disclosure summary="Import from a repository address instead">
              <Stack gap={3} paddingTop={2}>
                {repoFields}
                <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                  Statecraft copies the repository to this computer, then the coding agent reads it.
                </Text>
              </Stack>
            </Disclosure>
          </>
        ) : (
          <>
            <Stack gap={3}>
              {repoFields}
              <Disclosure summary="Already working in an open terminal or another MCP client?">
                <Stack gap={2} paddingTop={2}>
                  <Text size="xs" tone="secondary">
                    Run <code>statecraft mcp install</code> once if needed. Then ask your agent:
                  </Text>
                  <CopyField size="sm" label="Ask your coding agent" value={oneLiner} />
                </Stack>
              </Disclosure>
            </Stack>

            <Disclosure summary="Import from a folder on this computer instead">
              <Stack gap={3} paddingTop={2}>
                <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                  Use this if your code is not in a repository Statecraft can reach.{' '}
                  {folderSourceNote(isLocalOnly)}
                </Text>
                {folderFields}
              </Stack>
            </Disclosure>
          </>
        )}

        {isLocalOnly ? (
          <Disclosure
            summary="Import with an LLM API key or Ollama instead"
            meta={serverImportMeta(isLocalOnly)}
          >
            <Stack gap={2.5} paddingTop={2}>
              <GroupedList>
                {folderImportAllowed ? (
                  <ChoiceRow
                    mark={importSourceTile('folder')}
                    title={IMPORT_SOURCE_LABEL.folder}
                    status="Read a local folder with your own API key or Ollama"
                    onClick={() => onPickServerSource('folder')}
                  />
                ) : null}
                {remoteRows.map((row) => (
                  <ChoiceRow
                    key={row.source}
                    mark={importSourceTile(row.source)}
                    title={IMPORT_SOURCE_LABEL[row.source]}
                    status={row.detail}
                    trailing={importSourceTrailing(row)}
                    onClick={() => onPickServerSource(row.source)}
                  />
                ))}
              </GroupedList>
            </Stack>
          </Disclosure>
        ) : remoteRows.length > 0 ? (
          <Disclosure
            summary="Or import from GitHub or GitLab without a coding agent"
            meta={serverImportMeta(isLocalOnly)}
          >
            <Stack gap={2.5} paddingTop={2}>
              <GroupedList>
                {remoteRows.map((row) => (
                  <ChoiceRow
                    key={row.source}
                    mark={importSourceTile(row.source)}
                    title={IMPORT_SOURCE_LABEL[row.source]}
                    status={row.detail}
                    trailing={importSourceTrailing(row)}
                    onClick={() => onPickServerSource(row.source)}
                  />
                ))}
              </GroupedList>
            </Stack>
          </Disclosure>
        ) : null}

        <Row>
          <Button onClick={onCancel}>Cancel</Button>
        </Row>
      </Stack>
    </Stack>
  );
}
