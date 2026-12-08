import { useEffect, useState } from 'react';
import { UpdateIcon } from '@radix-ui/react-icons';
import { AccountLayout } from './AccountLayout';
import { McpCodingAgentsCard } from '../components/account/McpCodingAgentsCard';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { isDesktop } from '../lib/desktop';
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
            <>
              Settings for running Statecraft on {desktop ? 'this Mac' : 'this computer'} —
              where projects sync to disk, the command-line tool, and background file sync.
            </>
          }
        />

        {!available ? (
          <Stack paddingY={6}>
            <Text as="p" size="sm" tone="secondary">
              Local machine settings are available in the Statecraft desktop app or when
              running <code>statecraft local start</code> on this computer.
            </Text>
          </Stack>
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
                            {desktop ? 'Installed' : 'Available'} ·{' '}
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
                      <Button
                        variant="secondary"
                        disabled={busy === 'cli'}
                        onClick={() => void toggleCli(false)}
                      >
                        {busy === 'cli' ? 'Working…' : 'Uninstall'}
                      </Button>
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
                          ? 'Folder sync process is not running. Start with `statecraft local start` (or pass `--sync` to the local stack) to mirror files continuously.'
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
                  help="Statecraft is running locally on this Mac. Connect to a shared team server to collaborate and sync its projects to a separate folder."
                >
                  <ControlRow>
                    <Row grow gap={2}>
                      <StatusDot tone="success">{null}</StatusDot>
                      <Text size="sm">Running on this Mac</Text>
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
