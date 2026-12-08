import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { McpCodingAgentsCard } from '../account/McpCodingAgentsCard';
import { LocalAgentImportRunBody } from '../firstUse/LocalAgentImportRunBody';
import { SelectedSourceBar } from '../git/SelectedSourceBar';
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
import { runtimeConfig } from '../../lib/runtimeConfig';
import {
  Button,
  CopyField,
  Disclosure,
  Eyebrow,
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
  onCancel,
}: {
  workspaceId: Id<'workspaces'>;
  source?: ImportSource;
  onSourceChange: (source: ImportSource) => void;
  onCancel: () => void;
}) {
  const navigate = useNavigate();
  const workspaces = useQuery(api.workspaces.list);
  const { rows } = useImportSources();
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<LocalAgentRunSnapshot | null>(null);
  const [liveSnap, setLiveSnap] = useState<LocalAgentRunSnapshot | null>(null);
  const { error, handleError, clearError } = useErrorState();

  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const oneLiner = buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1);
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
      handleError(e, 'Could not start coding agent');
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
      handleError(e, 'Could not start coding agent');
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
                : `Importing ${current.repoName}`
            }
            description={
              current.state === 'succeeded'
                ? 'Live component bundle published and registered for continuous local rebuilds.'
                : `${current.clientLabel} is inspecting the repository, writing statecraft.yaml, verifying the Vite bundle against existing node_modules, and publishing.`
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
            onRetry={(clientId, folder) => void startWithFolder(clientId, folder)}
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

  return (
    <Stack align="center">
      <Stack gap={6} width="100%" maxWidth={680}>
        <PageHeader
          title="Import a design system"
          description="Choose a React or Vue repository on this computer and let your coding agent bundle its real components locally — reusing existing dependencies with no extra API key."
          spaceBelow={0}
        />

        {source ? <SelectedSourceBar source={source} onChange={onSourceChange} /> : null}

        {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

        <Stack gap={3}>
          <Eyebrow>Import with a coding agent</Eyebrow>
          <McpCodingAgentsCard
            onPickAndRun={(client) => void handlePickAndRun(client)}
            busyClientId={busyClientId}
          />
          <Disclosure summary="Already working in an open terminal or another MCP client?">
            <Stack gap={2} paddingTop={2}>
              <Text size="xs" tone="secondary">
                Run <code>statecraft mcp install</code> once if needed, then ask
                inside the repository:
              </Text>
              <CopyField size="sm" label="Ask your coding agent" value={oneLiner} />
            </Stack>
          </Disclosure>
        </Stack>

        {!source && !isLocalOnly && remoteRows.length > 0 ? (
          <Disclosure
            summary="Or import from GitHub or GitLab without a coding agent"
            meta="Background worker"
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
                    onClick={() => onSourceChange(row.source)}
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
