import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '../../server/runtime/react';
import { UpdateIcon } from '@radix-ui/react-icons';
import { api } from '../../backend/_generated/api';
import { AccountLayout } from './AccountLayout';
import { McpCodingAgentsCard } from '../components/account/McpCodingAgentsCard';
import { useAnthropicKeyReady } from '../components/account/useAnthropicKeyReady';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { desktopAppLink, isDesktop } from '../lib/desktop';
import { isMacPlatform } from '../lib/platformKeys';
import {
  canManageLocalMachine,
  chooseFolder,
  cliInstallStatus,
  getDaemonStatus,
  installCli,
  localSettingsLabel,
  openFolder,
  pickSyncFolder,
  triggerSyncNow,
  uninstallCli,
  type DaemonStatus,
} from '../lib/localMachine';
import type { CliInstallStatus } from '../lib/desktopTypes';
import { runtimeConfig } from '../lib/runtimeConfig';
import {
  Button,
  Card,
  CopyField,
  Divider,
  List,
  ListItem,
  Page,
  PageHeader,
  Row,
  SettingsSection,
  Spinning,
  Stack,
  StatusDot,
  Text,
} from '../ui';

// Account → App settings / Local settings. Machine-global settings for both
// the macOS desktop app and browser `statecraft local`: where Statecraft syncs
// projects to disk (so coding agents can edit them), the `statecraft` CLI
// binary, and the background sync daemon's status.

function ControlRow({ children }: { children: React.ReactNode }) {
  return (
    <Card tone="quiet" paddingX={4} paddingY={3}>
      <Row gap={3} wrap>
        {children}
      </Row>
    </Card>
  );
}

function startingUpLabel(status: DaemonStatus): string {
  const startup = status.startup;
  if (startup?.phase === 'watching' && startup.total > 0) {
    return `Setting up sync. ${startup.done} of ${startup.total} projects.`;
  }
  return 'Setting up sync. Starting projects and design systems.';
}

export function AccountDesktopRoute() {
  const desktop = isDesktop();
  const available = canManageLocalMachine();
  const localMode = runtimeConfig().localMode;
  const title = localSettingsLabel();

  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [cli, setCli] = useState<CliInstallStatus | null>(null);
  const [busy, setBusy] = useState<'folder' | 'cli' | 'sync' | null>(null);
  const { error, handleError, clearError } = useErrorState();

  const syncProcessStopped = status?.sync_process_running === false;
  const settingUp =
    available &&
    !syncProcessStopped &&
    status?.folder != null &&
    status?.projects_loaded === false;

  useEffect(() => {
    if (!available) return;
    void getDaemonStatus().then(setStatus).catch(handleError);
    void cliInstallStatus().then(setCli).catch(handleError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available]);

  useEffect(() => {
    if (!settingUp) return;
    let cancelled = false;
    const id = setInterval(() => {
      void getDaemonStatus()
        .then((s) => {
          if (!cancelled) setStatus(s);
        })
        .catch(() => {
          /* transient; the next tick retries */
        });
    }, 2500);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [settingUp]);

  const changeFolder = async () => {
    clearError();
    setBusy('folder');
    try {
      const path = await pickSyncFolder();
      if (path) setStatus(await chooseFolder(path));
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  };

  const syncNow = async () => {
    clearError();
    setBusy('sync');
    try {
      setStatus(await triggerSyncNow());
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  };

  const toggleCli = async (install: boolean) => {
    clearError();
    setBusy('cli');
    try {
      setCli(await (install ? installCli() : uninstallCli()));
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <AccountLayout active="desktop">
      <Page>
        <PageHeader
          title={title}
          description={
            available ? (
              <>
                Settings for running Statecraft on {isMacPlatform() ? 'this Mac' : 'this computer'} —
                where projects sync to disk, the command-line tool, and background file sync.
              </>
            ) : (
              'What works directly in this browser, what the command-line tool and your coding agent add on your computer, and when an LLM API key or the desktop app is needed.'
            )
          }
        />

        {!available ? (
          <BrowserTeamServerGuide />
        ) : (
          <Stack gap={4}>
            {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

            <Stack>
              {/* Sync folder */}
              <SettingsSection
                title="Sync folder"
                help="Statecraft mirrors every project to this folder as editable files, so Cursor, Claude Code and other coding agents can work on them."
              >
                <ControlRow>
                  {status?.folder ? (
                    <>
                      <Stack grow minWidth={200}>
                        <Text as="code" mono size="sm" tone="primary" truncate>
                          {status.folder}
                        </Text>
                      </Stack>
                      <Row gap={2}>
                        <Button
                          variant="secondary"
                          onClick={() => void openFolder(status.folder as string)}
                        >
                          Open
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy === 'folder'}
                          onClick={() => void changeFolder()}
                        >
                          {busy === 'folder' ? 'Choosing…' : 'Change…'}
                        </Button>
                      </Row>
                    </>
                  ) : (
                    <>
                      <Stack grow>
                        <Text size="sm" tone="secondary">
                          No sync folder configured yet — nothing is syncing to disk.
                        </Text>
                      </Stack>
                      <Button
                        variant="primary"
                        disabled={busy === 'folder'}
                        onClick={() => void changeFolder()}
                      >
                        {busy === 'folder' ? 'Choosing…' : 'Choose folder…'}
                      </Button>
                    </>
                  )}
                </ControlRow>
              </SettingsSection>

              {/* Coding agents (MCP) */}
              <SettingsSection
                title="Coding agents (MCP)"
                help={
                  <>
                    Register{' '}
                    <Text as="code" mono size="2xs">
                      statecraft mcp
                    </Text>{' '}
                    so Claude Code, Cursor, Claude Desktop, and Codex can import
                    local repositories and edit Statecraft projects live.
                  </>
                }
              >
                <McpCodingAgentsCard />
              </SettingsSection>

              {/* Command line */}
              <SettingsSection
                title="Command line"
                help={
                  desktop ? (
                    <>
                      Install the{' '}
                      <Text as="code" mono size="2xs">
                        statecraft
                      </Text>{' '}
                      command to manage workspaces and design systems from a terminal.
                    </>
                  ) : (
                    <>
                      Active{' '}
                      <Text as="code" mono size="2xs">
                        statecraft
                      </Text>{' '}
                      command-line binary serving this local instance.
                    </>
                  )
                }
              >
                <ControlRow>
                  <Row grow gap={2}>
                    {cli?.installed && <StatusDot tone="success">{null}</StatusDot>}
                    <Stack grow minWidth={200}>
                      <Text size="sm" truncate>
                        {cli === null ? (
                          'Checking…'
                        ) : cli.installed ? (
                          <>
                            {cli.managedBy === 'homebrew'
                              ? 'Installed via Homebrew'
                              : desktop
                                ? 'Installed'
                                : 'Available'}{' '}
                            ·{' '}
                            <Text as="code" mono size="xs" tone="secondary">
                              {cli.targetPath}
                            </Text>
                          </>
                        ) : cli.otherTarget ? (
                          `A different "statecraft" is installed (${cli.otherTarget})`
                        ) : (
                          'Not installed'
                        )}
                      </Text>
                    </Stack>
                  </Row>
                  {desktop ? (
                    cli && cli.installed ? (
                      cli.managedBy === 'homebrew' ? (
                        <Button
                          variant="secondary"
                          disabled
                          title="Managed by Homebrew — use `brew uninstall` to remove"
                        >
                          Managed by Homebrew
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          disabled={busy === 'cli'}
                          onClick={() => void toggleCli(false)}
                        >
                          {busy === 'cli' ? 'Working…' : 'Uninstall'}
                        </Button>
                      )
                    ) : (
                      <Button
                        variant="primary"
                        disabled={busy === 'cli' || (cli !== null && cli.sourcePath === null)}
                        title={
                          cli && cli.sourcePath === null
                            ? 'The bundled CLI binary could not be located'
                            : undefined
                        }
                        onClick={() => void toggleCli(true)}
                      >
                        {busy === 'cli'
                          ? 'Installing…'
                          : cli?.otherTarget
                            ? 'Replace'
                            : 'Install'}
                      </Button>
                    )
                  ) : null}
                </ControlRow>
              </SettingsSection>

              {/* Background sync */}
              <SettingsSection
                title="Background sync"
                help={
                  localMode
                    ? 'The sync daemon keeps the local database and your disk folder in step while Statecraft runs.'
                    : 'The sync daemon keeps your disk folder and the workspace server in step while the app runs.'
                }
              >
                <ControlRow>
                  <Row grow gap={2}>
                    {status?.signed_in &&
                      !syncProcessStopped &&
                      status.folder &&
                      !settingUp &&
                      !status.projects_error && <StatusDot tone="success">{null}</StatusDot>}
                    {settingUp && (
                      <Text tone="warning">
                        <Spinning>
                          <UpdateIcon aria-hidden width={13} height={13} />
                        </Spinning>
                      </Text>
                    )}
                    <Text size="sm">
                      {status === null
                        ? 'Checking…'
                        : syncProcessStopped
                          ? (
                            <>
                              Folder sync process is not running. Start with <code>statecraft local start</code> to
                              mirror files continuously.
                            </>
                          )
                          : !status.signed_in
                            ? 'The sync daemon is signed out.'
                            : settingUp
                              ? startingUpLabel(status)
                              : status.projects_error
                                ? 'Sync hit a problem — the daemon will keep retrying in the background.'
                                : status.folder
                                  ? `Running · syncing ${status.projects.length} project${status.projects.length === 1 ? '' : 's'} to disk`
                                  : 'Signed in — choose a sync folder above to start syncing.'}
                    </Text>
                  </Row>
                  {status?.signed_in && !syncProcessStopped && status.folder ? (
                    <Button
                      variant="secondary"
                      disabled={busy === 'sync'}
                      onClick={() => void syncNow()}
                    >
                      {busy === 'sync' ? 'Syncing…' : 'Sync now'}
                    </Button>
                  ) : null}
                </ControlRow>
              </SettingsSection>

              {/* Deployment switch (desktop app in local mode) */}
              {desktop && localMode && (
                <SettingsSection
                  title="Deployment"
                  help={`Statecraft is running locally on ${isMacPlatform() ? 'this Mac' : 'this computer'}. Connect to a shared team server to collaborate and sync its projects to a separate folder.`}
                >
                  <ControlRow>
                    <Row grow gap={2}>
                      <StatusDot tone="success">{null}</StatusDot>
                      <Text size="sm">Running on {isMacPlatform() ? 'this Mac' : 'this computer'}</Text>
                    </Row>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        void import('../lib/desktopBridge').then((m) => m.showJoinTeamServer());
                      }}
                    >
                      Join a team server…
                    </Button>
                  </ControlRow>
                </SettingsSection>
              )}
            </Stack>
          </Stack>
        )}
      </Page>
    </AccountLayout>
  );
}

// Shown when opening a team server in a regular web browser (`!canManageLocalMachine()`).
// Explains what works in the browser as-is, what the `statecraft` CLI + MCP add on
// macOS and Linux without an LLM API key, and when an LLM API key or
// the macOS desktop app is needed for in-app agent screens.
function BrowserTeamServerGuide() {
  const connection = useQuery(api.agentRuns.myConnection, {});
  const { loading: keyLoading, ready: keyReady } = useAnthropicKeyReady();
  const origin = runtimeConfig().editorOrigin ?? window.location.origin;
  const connectCmd = `statecraft login ${origin} && statecraft mcp install`;
  const syncCmd = 'statecraft sync ~/Statecraft';

  return (
    <Stack>
      <SettingsSection
        title="In this browser"
        help="Works in any browser with no local install and no LLM API key."
      >
        <Card tone="quiet" paddingX={4} paddingY={3.5}>
          <List size="sm" tone="secondary" loose>
            <ListItem>
              Edit frames on the canvas, adjust typed component props, wire transitions, and click
              through flows in Play mode.
            </ListItem>
            <ListItem>
              Pin comments to components, review version history, and share projects across
              workspaces.
            </ListItem>
            <ListItem>
              Import a design system or user journey through a coding agent on your computer
              (started from the Import screen with a terminal command).
            </ListItem>
          </List>
        </Card>
      </SettingsSection>

      <SettingsSection
        title="Command line & coding agents"
        help="Works on macOS and Linux with your own Claude Code, Codex, Cursor or Claude Desktop sign-in — no LLM API key needed on this server."
      >
        <Stack gap={3}>
          {connection ? (
            <ControlRow>
              <Row grow gap={2}>
                <StatusDot tone="success">{null}</StatusDot>
                <Text size="sm">A coding agent on your computer has connected to this server</Text>
              </Row>
            </ControlRow>
          ) : null}

          <Card tone="quiet" paddingX={4} paddingY={3.5}>
            <Stack gap={3}>
              <CopyField
                size="sm"
                label="1. Sign in from the terminal and connect your coding agents"
                value={connectCmd}
              />
              <CopyField
                size="sm"
                label="2. Mirror projects to editable .jsx or .vue files on disk"
                value={syncCmd}
              />
              <Divider />
              <List size="sm" tone="secondary" loose>
                <ListItem>
                  Import design systems and journeys, write implementation plans, or apply project
                  and component edits in a local checkout by asking your coding agent over{' '}
                  <code>statecraft mcp</code>.
                </ListItem>
                <ListItem>
                  Build and watch a local design system with <code>statecraft design-system add</code>{' '}
                  or connect component sources with <code>statecraft design-system connect --folder</code>.
                </ListItem>
              </List>
            </Stack>
          </Card>
        </Stack>
      </SettingsSection>

      <SettingsSection
        title="AI features in the editor"
        help="AI chat, handoffs (pull requests, merge requests, issues, Linear, Notion, Markdown plans), Trace a page, Import from Figma, and editing components from source."
      >
        <Stack gap={3}>
          <Card tone="quiet" paddingX={4} paddingY={3.5}>
            <Stack gap={3}>
              <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                A web browser cannot launch Claude Code or Codex on your computer automatically. To
                use these features directly in Statecraft, pick either option below:
              </Text>

              <Divider />

              <Row justify="between" gap={3} wrap>
                <Stack grow gap={1} minWidth={220}>
                  <Row gap={2}>
                    {!keyLoading && (
                      <StatusDot tone={keyReady ? 'success' : 'neutral'}>{null}</StatusDot>
                    )}
                    <Text size="sm" weight="medium">
                      Use this browser
                    </Text>
                  </Row>
                  <Text size="xs" tone="secondary" lineHeight="normal">
                    {keyLoading
                      ? 'Checking LLM API key…'
                      : keyReady
                        ? 'Ready — an LLM API key is configured, so every AI feature works in this browser.'
                        : 'Needs an LLM API key (yours under Integrations, or a shared key set on this server).'}
                  </Text>
                </Stack>
                {!keyLoading && !keyReady ? (
                  <Button asChild size="sm" variant="primary">
                    <Link to="/account/integrations">Add LLM API key</Link>
                  </Button>
                ) : null}
              </Row>

              <Divider />

              <Row justify="between" gap={3} wrap>
                <Stack grow gap={1} minWidth={220}>
                  <Text size="sm" weight="medium">
                    Use the desktop app
                  </Text>
                  <Text size="xs" tone="secondary" lineHeight="normal">
                    The Statecraft desktop app joins this server, runs these features through local
                    Claude Code or Codex with no LLM API key, and connects local folders without the
                    terminal.
                  </Text>
                </Stack>
                <Button asChild size="sm" variant="secondary">
                  <a href={desktopAppLink('/account/desktop')}>Open in the desktop app</a>
                </Button>
              </Row>
            </Stack>
          </Card>
        </Stack>
      </SettingsSection>
    </Stack>
  );
}
