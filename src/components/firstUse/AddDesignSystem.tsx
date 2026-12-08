import { useState } from 'react';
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
 */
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
  const [activeRun, setActiveRun] = useState<LocalAgentRunSnapshot | null>(null);
  const { error, handleError, clearError } = useErrorState();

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
        Run once on your development machine to sign in and register{' '}
        <code>statecraft mcp</code>:
      </Text>
      <CopyField size="sm" label="MCP install command" value={serverSetupCmd} />
      <Text size="xs" tone="secondary">
        Then open your component repository in Claude Code, Codex, or Cursor and ask:
      </Text>
      <CopyField size="sm" label="Ask your coding agent" value={oneLiner} />
    </Stack>
  );

  return (
    <FirstUseShell
      heading="Import your components"
      lede="Choose a React or Vue repository and let your coding agent bundle its real components locally — reusing existing dependencies with no extra API key."
    >
      <Stack gap={7}>
        <Stack gap={3}>
          <Eyebrow>Import with a coding agent</Eyebrow>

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
                    Run <code>statecraft mcp install</code> once if needed, then
                    ask inside your repository:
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
                      Pick a repository folder on your Mac and run Claude Code,
                      Codex, Cursor, or Claude Desktop — reusing existing local
                      dependencies with no extra API key. This page advances to
                      Projects automatically as soon as publish completes.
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
            meta="Background worker"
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
