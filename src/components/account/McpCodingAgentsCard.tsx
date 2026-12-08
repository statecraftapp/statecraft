import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ClaudeMark, CursorMark } from '../icons/AgentMarks';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import {
  getMcpStatus,
  installMcpClient,
  type McpClientStatus,
  type McpSetupStatus,
} from '../../lib/localMachine';
import {
  Button,
  GroupedList,
  GroupedRow,
  Icon,
  IconTile,
  Row,
  Stack,
  Tag,
} from '../../ui';

function compactHomePath(raw: string): string {
  for (const suffix of [
    '/.claude.json',
    '/.cursor/mcp.json',
    '/Library/Application Support/Claude/claude_desktop_config.json',
    '/.config/Claude/claude_desktop_config.json',
    '/.codex/config.toml',
  ]) {
    if (raw.endsWith(suffix)) return `~${suffix}`;
  }
  const macMatch = /^\/Users\/[^/]+(\/.*)$/.exec(raw);
  if (macMatch) return `~${macMatch[1]}`;
  const linuxMatch = /^\/home\/[^/]+(\/.*)$/.exec(raw);
  if (linuxMatch) return `~${linuxMatch[1]}`;
  return raw;
}

function clientTile(id: string) {
  if (id === 'claude-code' || id === 'claude-desktop') {
    return (
      <IconTile size={36} tone="well">
        <ClaudeMark size={18} />
      </IconTile>
    );
  }
  if (id === 'cursor') {
    return (
      <IconTile size={36} tone="well">
        <CursorMark size={17} />
      </IconTile>
    );
  }
  return (
    <IconTile size={36} tone="well">
      <Icon name="terminal" size={16} />
    </IconTile>
  );
}

function sortClients(
  clients: McpClientStatus[],
  launchMode: boolean,
): McpClientStatus[] {
  return [...clients].sort((a, b) => {
    const score = (c: McpClientStatus) => {
      if (launchMode) {
        if (c.canRunInApp) return 4;
        if (c.canOpenApp) return 3;
      }
      if (c.installed) return 2;
      if (c.detected) return 1;
      return 0;
    };
    return score(b) - score(a);
  });
}

export function McpCodingAgentsCard({
  footer,
  onStatusChange,
  onPickAndRun,
  busyClientId = null,
  runActionLabel = 'Choose folder & import…',
  busyActionLabel = 'Choosing folder…',
  disabled = false,
}: {
  footer?: ReactNode;
  onStatusChange?: (status: McpSetupStatus) => void;
  /** When set, offers 1-click folder pick (or direct launch) + in-app agent execution. */
  onPickAndRun?: (client: McpClientStatus) => void;
  busyClientId?: string | null;
  runActionLabel?: string;
  busyActionLabel?: string;
  disabled?: boolean;
}) {
  const [mcp, setMcp] = useState<McpSetupStatus | null>(null);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [justInstalledId, setJustInstalledId] = useState<string | null>(null);
  const { error, handleError, clearError } = useErrorState();

  const applyStatus = useCallback(
    (next: McpSetupStatus) => {
      setMcp(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  useEffect(() => {
    void getMcpStatus().then(applyStatus).catch(handleError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyStatus]);

  const handleInstall = async (clientId: string) => {
    clearError();
    setInstallingId(clientId);
    try {
      const next = await installMcpClient(clientId);
      applyStatus(next);
      setJustInstalledId(clientId);
    } catch (e) {
      handleError(e, 'Could not configure coding agent');
    } finally {
      setInstallingId(null);
    }
  };

  const launchMode = Boolean(onPickAndRun);
  const clients = mcp ? sortClients(mcp.clients, launchMode) : [];
  const hasInAppCli = clients.some((c) => c.canRunInApp);
  const anyBusy = installingId !== null || busyClientId !== null;

  return (
    <Stack gap={2.5}>
      {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
      <GroupedList footer={footer}>
        {mcp === null ? (
          <GroupedRow
            lead={
              <IconTile size={36} tone="well">
                <Icon name="terminal" size={16} />
              </IconTile>
            }
            title="Checking coding agents…"
            status="Inspecting installed coding agents"
            chevron={false}
          />
        ) : (
          clients.map((client) => {
            const pathLabel = compactHomePath(client.configPath);

            if (onPickAndRun && (client.canRunInApp || client.canOpenApp)) {
              const isBusy = busyClientId === client.id;
              const statusLine = client.canRunInApp
                ? `Runs directly in Statecraft using existing ${client.label} sign-in`
                : client.id === 'cursor'
                  ? 'Opens folder in Cursor Composer with prompt pre-filled'
                  : 'Opens Claude Desktop with prompt pre-filled';
              const buttonLabel = isBusy
                ? busyActionLabel
                : client.canRunInApp
                  ? runActionLabel
                  : `Open in ${client.label}…`;
              const primary = client.canRunInApp || !hasInAppCli;

              return (
                <GroupedRow
                  key={client.id}
                  lead={clientTile(client.id)}
                  title={client.label}
                  status={statusLine}
                  chevron={false}
                  trailing={
                    <Row gap={2}>
                      <Button
                        size="sm"
                        variant={primary ? 'primary' : 'secondary'}
                        disabled={anyBusy || disabled}
                        onClick={() => onPickAndRun(client)}
                      >
                        {buttonLabel}
                      </Button>
                    </Row>
                  }
                />
              );
            }

            const statusLine = client.installed
              ? justInstalledId === client.id
                ? `${pathLabel} · Restart ${client.label} if already open`
                : pathLabel
              : client.detected
                ? `Detected · ${pathLabel}`
                : pathLabel;

            return (
              <GroupedRow
                key={client.id}
                lead={clientTile(client.id)}
                title={client.label}
                status={statusLine}
                chevron={false}
                trailing={
                  client.installed ? (
                    <Tag tone="success" pill>
                      Connected
                    </Tag>
                  ) : (
                    <Row gap={2}>
                      <Button
                        size="sm"
                        variant={
                          !launchMode && client.detected ? 'primary' : 'secondary'
                        }
                        disabled={anyBusy}
                        onClick={() => void handleInstall(client.id)}
                      >
                        {installingId === client.id
                          ? 'Connecting…'
                          : launchMode
                            ? 'Configure MCP'
                            : 'Connect'}
                      </Button>
                    </Row>
                  )
                }
              />
            );
          })
        )}
      </GroupedList>
    </Stack>
  );
}
