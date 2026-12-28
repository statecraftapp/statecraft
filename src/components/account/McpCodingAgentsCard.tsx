import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ClaudeMark, CursorMark } from '../icons/AgentMarks';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { translateLocalError } from '../../utils/errorMessages';
import {
  getMcpStatus,
  installMcpClient,
  type McpClientStatus,
  type McpSetupStatus,
} from '../../lib/localMachine';
import {
  Button,
  Callout,
  GroupedList,
  GroupedRow,
  Icon,
  IconTile,
  Row,
  Stack,
  Tag,
  Text,
  TextLink,
} from '../../ui';

// Where to get each coding agent, for a computer that has none.
const AGENT_DOWNLOADS = [
  { label: 'Claude Code', href: 'https://code.claude.com/docs/en/quickstart' },
  { label: 'Codex', href: 'https://developers.openai.com/codex/cli' },
  { label: 'Cursor', href: 'https://cursor.com/download' },
];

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

function sortClients(clients: McpClientStatus[], launchMode: boolean): McpClientStatus[] {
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
  noAgentsFallback,
  onStatusChange,
  onPickAndRun,
  busyClientId = null,
  runActionLabel = 'Choose folder & import…',
  busyActionLabel = 'Choosing folder…',
  disabled = false,
}: {
  footer?: ReactNode;
  /** Optional fallback action shown inside the no-agents Callout (e.g. BYO LLM key / Ollama). */
  noAgentsFallback?: ReactNode;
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
  const { error, setError, clearError } = useErrorState();

  const applyStatus = useCallback(
    (next: McpSetupStatus) => {
      setMcp(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  // The check runs the `statecraft` command on this computer. If that fails,
  // say so and offer to try again, rather than "Checking…" for ever.
  const [checkFailed, setCheckFailed] = useState(false);
  useEffect(() => {
    void getMcpStatus()
      .then(applyStatus)
      .catch(() => setCheckFailed(true));
  }, [applyStatus]);

  const handleInstall = async (clientId: string) => {
    clearError();
    setInstallingId(clientId);
    try {
      const next = await installMcpClient(clientId);
      applyStatus(next);
      setJustInstalledId(clientId);
    } catch (e) {
      setError(translateLocalError(e, 'Could not configure coding agent'));
    } finally {
      setInstallingId(null);
    }
  };

  const launchMode = Boolean(onPickAndRun);
  const clients = mcp ? sortClients(mcp.clients, launchMode) : [];
  const hasInAppCli = clients.some((c) => c.canRunInApp);
  const anyBusy = installingId !== null || busyClientId !== null;
  const noneFound =
    mcp !== null &&
    !clients.some((c) => c.detected || c.installed || c.canRunInApp || c.canOpenApp);
  const [checking, setChecking] = useState(false);
  const checkAgain = async () => {
    setChecking(true);
    try {
      applyStatus(await getMcpStatus());
      setCheckFailed(false);
    } catch {
      setCheckFailed(true);
    } finally {
      setChecking(false);
    }
  };
  const checkAgainButton = (
    <Button size="sm" onClick={() => void checkAgain()} disabled={checking}>
      {checking ? 'Checking…' : 'Check again'}
    </Button>
  );

  return (
    <Stack gap={2.5}>
      {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
      {checkFailed && mcp === null ? (
        <Callout
          tone="warning"
          title="Could not check which coding agents are installed"
          actions={checkAgainButton}
          note={
            <Text as="p" size="sm">
              Statecraft runs the <code>statecraft</code> command to check. Make sure it
              is installed, then check again.
            </Text>
          }
        />
      ) : null}
      {noneFound ? (
        <Callout
          tone="warning"
          title="No coding agent found on this computer"
          actions={
            noAgentsFallback ? (
              <Row gap={2} wrap align="center">
                {checkAgainButton}
                {noAgentsFallback}
              </Row>
            ) : (
              checkAgainButton
            )
          }
          note={
            <Text as="p" size="sm">
              Install one of these, sign in to it, then check again:{' '}
              {AGENT_DOWNLOADS.map((a, i) => (
                <span key={a.label}>
                  {i > 0 ? (i === AGENT_DOWNLOADS.length - 1 ? ' or ' : ', ') : ''}
                  <TextLink href={a.href} target="_blank" rel="noreferrer">
                    {a.label}
                  </TextLink>
                </span>
              ))}
              .
            </Text>
          }
        />
      ) : null}
      {mcp === null && checkFailed ? null : (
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
      )}
    </Stack>
  );
}
