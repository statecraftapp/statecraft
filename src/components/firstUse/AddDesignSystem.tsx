import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { desktopImportComponentsLink } from '../../lib/desktop';
import {
  buildMcpImportOneLiner,
  canManageLocalMachine,
  getLocalAgentImport,
  pickImportFolder,
  startLocalAgentImport,
  type LocalAgentRunSnapshot,
  type McpClientStatus,
} from '../../lib/localMachine';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { McpCodingAgentsCard } from '../account/McpCodingAgentsCard';
import { ClaudeMark, CursorMark } from '../icons/AgentMarks';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  importSourceTrailing,
  useImportSources,
  type ImportSource,
} from '../git/importSources';
import { FirstUseShell } from './FirstUseShell';
import { LocalAgentImportRun } from './LocalAgentImportRun';
import {
  Button,
  Card,
  CopyField,
  Disclosure,
  Divider,
  Eyebrow,
  GroupedList,
  Icon,
  IconTile,
  Row,
  Stack,
  Text,
  TextLink,
} from '../../ui';
import { ChoiceRow } from '../../ui/FirstUse/FirstUse';

/**
 * First-use entry screen (`/w/$workspaceId/start`).
 *
 * On a local machine (`Statecraft.app` or `statecraft local`), clicking
 * "Choose folder & import…" opens the native OS folder dialog and runs the
 * user's installed coding agent (`Claude Code` or `Codex`) directly in-app
 * with a live Chalk `RunCard` + `ActivityLog`, reusing existing `node_modules`
 * and existing CLI credentials (zero `ANTHROPIC_API_KEY` and zero copy/paste).
 *
 * The run lives in the desktop app or launcher, not in Convex, so its ID is
 * kept in localStorage. After a reload this screen finds the run again rather
 * than offering to start a second import.
 */
function localRunKey(workspaceId: string): string {
  return `statecraft:firstUseLocalRun:${workspaceId}`;
}

export function AddDesignSystem({
  workspaceId,
  onPickSource,
  onPickLibrary,
}: {
  workspaceId: Id<'workspaces'>;
  onPickSource: (source: ImportSource) => void;
  onPickLibrary: () => void;
}) {
  const localMachine = canManageLocalMachine();
  const isLocalFirstUse = localMachine || runtimeConfig().localMode;
  const { rows } = useImportSources();
  const workspaces = useQuery(api.workspaces.list);

  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [activeRun, setActiveRunState] = useState<LocalAgentRunSnapshot | null>(null);
  const [restoring, setRestoring] = useState(
    () => localMachine && localStorage.getItem(localRunKey(workspaceId)) !== null,
  );
  const { error, handleError, clearError } = useErrorState();

  const setActiveRun = (snap: LocalAgentRunSnapshot | null) => {
    if (snap) localStorage.setItem(localRunKey(workspaceId), snap.runId);
    else localStorage.removeItem(localRunKey(workspaceId));
    setActiveRunState(snap);
  };

  useEffect(() => {
    const runId = localMachine ? localStorage.getItem(localRunKey(workspaceId)) : null;
    if (!runId) return;
    let cancelled = false;
    getLocalAgentImport(runId)
      .then((snap) => {
        if (cancelled) return;
        // Gone (the app restarted), cancelled or finished: start again from
        // this screen. A finished import has published, so StartRoute will
        // already have moved on if its design system still exists.
        if (snap && (snap.state === 'running' || snap.state === 'failed' || snap.state === 'launched_external')) {
          setActiveRunState(snap);
        } else {
          localStorage.removeItem(localRunKey(workspaceId));
        }
      })
      .catch(() => localStorage.removeItem(localRunKey(workspaceId)))
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });
    return () => {
      cancelled = true;
    };
  }, [localMachine, workspaceId]);

  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const oneLiner = buildMcpImportOneLiner(
    workspaceRef,
    workspaces?.length ?? 1,
  );

  const runWithFolder = async (clientId: string, folder: string) => {
    clearError();
    setBusyClientId(clientId);
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        folder,
        workspaceRef,
      });
      setActiveRun(snap);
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
      const snap = await startLocalAgentImport({
        client: client.id,
        folder,
        workspaceRef,
      });
      setActiveRun(snap);
    } catch (e) {
      handleError(e, 'Could not start coding agent');
    } finally {
      setBusyClientId(null);
    }
  };

  // A beat of blank while looking for a run started before a reload.
  if (restoring) return null;

  if (activeRun) {
    return (
      <LocalAgentImportRun
        initialSnapshot={activeRun}
        onBack={() => setActiveRun(null)}
        onRetry={(clientId, folder) => void runWithFolder(clientId, folder)}
      />
    );
  }

  const serverSetupCmd =
    typeof window !== 'undefined' && !runtimeConfig().localMode
      ? `statecraft login --server ${window.location.origin} && statecraft mcp install`
      : 'statecraft mcp install';
  // Statecraft Desktop is macOS only, so other browsers lead with the terminal.
  const onMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);

  const terminalSteps = (
    <Stack gap={2.5} paddingTop={onMac ? 2 : 0}>
      <Text size="xs" tone="secondary">
        On the computer that has your repository, run this once. It signs in and
        connects your coding agent to Statecraft:
      </Text>
      <CopyField size="sm" label="MCP install command" value={serverSetupCmd} />
      <Text size="xs" tone="secondary">
        Then open the repository in Claude Code, Codex or Cursor and ask:
      </Text>
      <CopyField size="sm" label="Ask your coding agent" value={oneLiner} />
    </Stack>
  );

  return (
    <FirstUseShell
      heading="Import your components"
      lede="Statecraft uses a coding agent on your computer to read a React or Vue repository and bring in its real components."
    >
      <Stack gap={7}>
        <Stack gap={3}>
          <Eyebrow>Import with a coding agent</Eyebrow>
          <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
            You need Claude Code, Codex or Cursor installed on the computer that has your
            repository. The import uses that agent and its sign-in. It takes about 10 minutes.
          </Text>

          {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

          {localMachine ? (
            <>
              <McpCodingAgentsCard
                onPickAndRun={(client) => void handlePickAndRun(client)}
                busyClientId={busyClientId}
              />
              <Disclosure summary="Already working in an open terminal or another MCP client?">
                <Stack gap={2} paddingTop={2}>
                  <Text size="xs" tone="secondary">
                    Run <code>statecraft mcp install</code> once. Then ask your
                    agent, inside your repository:
                  </Text>
                  <CopyField
                    size="sm"
                    label="Ask your coding agent"
                    value={oneLiner}
                  />
                </Stack>
              </Disclosure>
            </>
          ) : !onMac ? (
            <Card tone="raised" padding={4.5}>
              {terminalSteps}
            </Card>
          ) : (
            <>
              <Card
                tone="raised"
                padding={4.5}
                footer={
                  <Row gap={3} justify="between" wrap grow>
                    <Text size="xs" tone="secondary">
                      Need the Mac app?{' '}
                      <TextLink
                        href="https://github.com/statecraftapp/statecraft/releases/latest"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Download Statecraft Desktop →
                      </TextLink>
                    </Text>
                    <Button
                      variant="primary"
                      onClick={() => {
                        window.location.href = desktopImportComponentsLink(
                          window.location.origin,
                          workspaceRef,
                        );
                      }}
                    >
                      Choose folder in Statecraft Desktop…
                    </Button>
                  </Row>
                }
              >
                <Stack gap={3}>
                  <Row gap={2}>
                    <IconTile size={34} tone="well">
                      <ClaudeMark size={17} />
                    </IconTile>
                    <IconTile size={34} tone="well">
                      <CursorMark size={16} />
                    </IconTile>
                    <IconTile size={34} tone="well">
                      <Icon name="terminal" size={15} />
                    </IconTile>
                  </Row>
                  <Stack gap={1}>
                    <Text as="div" size="base" weight="medium">
                      Import a local repository with Statecraft Desktop
                    </Text>
                    <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                      Choose a repository folder on your Mac. Statecraft Desktop runs
                      your coding agent on it. This page moves on to Projects when
                      the import finishes.
                    </Text>
                  </Stack>
                </Stack>
              </Card>

              <Disclosure summary="Use the terminal instead of the Mac app">
                {terminalSteps}
              </Disclosure>
            </>
          )}
        </Stack>

        {!isLocalFirstUse ? (
          <Disclosure
            summary="Or import from GitHub or GitLab without a coding agent"
            meta="Runs on the server"
          >
            <Stack gap={2.5} paddingTop={2}>
              <GroupedList>
                {rows
                  .filter((row) => row.source !== 'folder')
                  .map((row) => (
                    <ChoiceRow
                      key={row.source}
                      mark={importSourceTile(row.source)}
                      title={IMPORT_SOURCE_LABEL[row.source]}
                      status={row.detail}
                      trailing={importSourceTrailing(row)}
                      onClick={() => onPickSource(row.source)}
                    />
                  ))}
              </GroupedList>
            </Stack>
          </Disclosure>
        ) : null}

        <Stack gap={3}>
          <Divider />
          <Stack gap={1.5}>
            {isLocalFirstUse ? (
              <Text as="p" size="xs" tone="secondary">
                Already have a <code>statecraft.yaml</code> in a local repo?{' '}
                <TextLink asChild>
                  <Link
                    to="/w/$workspaceId/design-systems"
                    params={{ workspaceId }}
                  >
                    Connect it directly →
                  </Link>
                </TextLink>
              </Text>
            ) : null}
            <Text as="p" size="xs" tone="tertiary">
              No repository handy?{' '}
              <TextLink
                href="#library"
                onClick={(e) => {
                  e.preventDefault();
                  onPickLibrary();
                }}
              >
                Try an open-source component library →
              </TextLink>
            </Text>
          </Stack>
        </Stack>
      </Stack>
    </FirstUseShell>
  );
}
