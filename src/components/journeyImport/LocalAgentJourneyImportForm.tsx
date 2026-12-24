import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { isSelectableDesignSystem } from '../../adapters/designSystemVisibility';
import { useErrorState } from '../../hooks/useErrorState';
import { translateLocalError } from '../../utils/errorMessages';
import {
  cancelLocalAgentImport,
  getLocalAgentImport,
  pickImportFolder,
  startLocalAgentImport,
  type LocalAgentRunSnapshot,
  type McpClientStatus,
} from '../../lib/localMachine';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { useDesignSystem } from '../../store/DesignSystemContext';
import type { DesignSystemAdapter } from '../../types/designSystem';
import { ErrorBanner } from '../ErrorBanner';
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
  Button,
  Card,
  CopyField,
  Disclosure,
  Eyebrow,
  Field,
  GroupedList,
  Icon,
  IconTile,
  Notice,
  PageHeader,
  Row,
  Select,
  Stack,
  Text,
  Textarea,
  TextLink,
} from '../../ui';
import { ChoiceRow } from '../../ui/FirstUse/FirstUse';

function componentCount(adapter: DesignSystemAdapter): string {
  const n = adapter.components.length;
  return `${n} ${n === 1 ? 'component' : 'components'}`;
}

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

export function LocalAgentJourneyImportForm({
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
  const { adapters } = useDesignSystem();
  const workspaces = useQuery(api.workspaces.list);
  const { rows } = useImportSources();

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

  const [designSystemId, setDesignSystemId] = useState<string>('');
  const [journeyPrompt, setJourneyPrompt] = useState('');
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<LocalAgentRunSnapshot | null>(null);
  const [liveSnap, setLiveSnap] = useState<LocalAgentRunSnapshot | null>(null);
  const { error, clearError, setError } = useErrorState();

  useEffect(() => {
    if (!designSystemId && selectableAdapters.length === 1) {
      setDesignSystemId(selectableAdapters[0].id);
    } else if (
      designSystemId &&
      !selectableAdapters.some((a) => a.id === designSystemId)
    ) {
      setDesignSystemId('');
    }
  }, [designSystemId, selectableAdapters]);

  const selectedAdapter =
    selectableAdapters.find((a) => a.id === designSystemId) ?? null;
  const framework = selectedAdapter?.framework === 'vue' ? 'vue' : 'react';
  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const isLocalOnly = runtimeConfig().localMode;

  const derivedProjectName = useMemo(() => {
    const first = journeyPrompt.trim().split(/\n/)[0]?.trim() ?? '';
    if (!first) return undefined;
    return first.length > 72 ? `${first.slice(0, 72).trim()}…` : first;
  }, [journeyPrompt]);

  const startWithFolder = async (clientId: string, folder: string) => {
    clearError();
    setBusyClientId(clientId);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        folder,
        workspaceRef,
        task: {
          kind: 'journey_import',
          designSystemId: designSystemId || undefined,
          projectName: derivedProjectName,
          prompt: journeyPrompt.trim() || undefined,
        },
      });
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
    const createdProjectId = current.createdProjectId;
    return (
      <Stack align="center">
        <Stack gap={6} width="100%" maxWidth={680}>
          <PageHeader
            title={
              current.state === 'succeeded'
                ? 'Journey imported'
                : `Importing journey from ${current.repoName}`
            }
            description={
              current.state === 'succeeded'
                ? 'States and interactive transitions are ready on the canvas.'
                : `${current.clientLabel} is reading routes and components in ${current.repoName} and authoring states via Statecraft MCP.`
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
            succeededStatusText={
              createdProjectId ? 'Project ready to open.' : 'Ready in Projects.'
            }
            succeededActions={
              <Row gap={2}>
                {createdProjectId ? (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      navigate({
                        to: '/w/$workspaceId/p/$projectId',
                        params: {
                          workspaceId,
                          projectId: createdProjectId as Id<'projects'>,
                        },
                      })
                    }
                  >
                    Open project
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      navigate({
                        to: '/w/$workspaceId',
                        params: { workspaceId },
                      })
                    }
                  >
                    Open Projects
                  </Button>
                )}
              </Row>
            }
          />
        </Stack>
      </Stack>
    );
  }

  const oneLiner = journeyPrompt.trim()
    ? `Import the "${journeyPrompt.trim().split(/\n/)[0]}" user journey from this repo into Statecraft workspace ${workspaceRef}`
    : `Import the main user journey from this repo into Statecraft workspace ${workspaceRef}`;
  const remoteRows = rows.filter((r) => r.source !== 'folder');

  return (
    <Stack align="center">
      <Stack gap={6} width="100%" maxWidth={680}>
        <PageHeader
          title="Import a journey"
          description="Choose a repository on this computer. Your coding agent rebuilds one of its user flows as a Statecraft project you can edit and click through."
          spaceBelow={0}
        />

        {source ? <SelectedSourceBar source={source} onChange={onSourceChange} /> : null}

        {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

        {selectableAdapters.length === 0 ? (
          <Notice tone="accent" title="Add a design system first.">
            Import your repository’s components before importing a journey so states
            render with real UI components.{' '}
            <TextLink asChild>
              <Link
                to="/w/$workspaceId/design-system-import/new"
                params={{ workspaceId }}
              >
                Import a design system →
              </Link>
            </TextLink>
          </Notice>
        ) : null}

        <Card tone="raised" padding={5}>
          <Stack gap={5}>
            <Field
              label="Design system"
              labelStyle="sentence"
              hint={
                selectedAdapter
                  ? `Imported as a ${framework === 'vue' ? 'Vue' : 'React'} project using ${selectedAdapter.name}.`
                  : 'Select which design system the imported states should build on.'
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

            <Field
              label="Describe the journey (optional)"
              labelStyle="sentence"
              hint="Leave blank to import the main user flow, or name a specific flow or route."
            >
              <Textarea
                size="lg"
                value={journeyPrompt}
                onChange={(e) => setJourneyPrompt(e.target.value)}
                rows={3}
                placeholder="e.g. Checkout flow: cart review, promo code, payment, and order confirmation."
              />
            </Field>
          </Stack>
        </Card>

        <Stack gap={3}>
          <Eyebrow>
            {designSystemId
              ? 'Choose repository & import with a coding agent'
              : 'Select a design system above to start'}
          </Eyebrow>
          <McpCodingAgentsCard
            onPickAndRun={(client) => void handlePickAndRun(client)}
            busyClientId={busyClientId}
            disabled={!designSystemId}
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
            meta="Runs on the server"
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
