import { useState } from 'react';
import { useAction, useMutation, useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import { AccountLayout } from './AccountLayout';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { GitlabSection, GitHostsSection } from '../components/account/GitHostsSection';
import { AnthropicKeyPanel } from '../components/account/AnthropicKeyPanel';
import { IntegrationRow, GitHubGlyph, MonogramGlyph } from '../components/account/integrationRows';
import { anthropicKeySectionHelp } from '../components/imports/modeCopy';
import { runtimeConfig } from '../lib/runtimeConfig';
import {
  Button, Input, Page, PageHeader, Row, SettingsSection, Stack, StatusDot, Text,
} from '../ui';

// Account → Integrations (issue #208 Phase 2). One home for every external
// connection: the GitHub App install (grounds plans and opens issues/PRs; moved
// here from the Profile page), other git hosts via a stored token (issue #207),
// and the publish destinations a proposal can post to (Linear, Notion). Tokens
// are verified on connect, stored encrypted, and only ever shown back as a label
// + last 4. Presentation follows AccountProfileRoute's "Connected accounts" list
// via the shared `IntegrationRow`: hairline-divided rows with right-aligned
// actions rather than filled cards.
//
// GitHub keeps its own section rather than becoming one row in a list of hosts.
// An App install is short-lived per-repo access managed on GitHub's side, and
// flattening it next to "paste a long-lived token" would imply a parity that
// does not exist.

type Provider = 'linear' | 'notion';

interface ProviderMeta {
  provider: Provider;
  name: string;
  blurb: string;
  placeholder: string;
  tokenName: string;
  helpText: string;
}

const PROVIDERS: ProviderMeta[] = [
  {
    provider: 'linear',
    name: 'Linear',
    blurb: 'Publish implementation plans as Linear issues.',
    placeholder: 'lin_api_…',
    tokenName: 'personal API key',
    helpText: 'Linear → Settings → Security & access → Personal API keys → New key.',
  },
  {
    provider: 'notion',
    name: 'Notion',
    blurb: 'Publish implementation plans as Notion pages.',
    placeholder: 'ntn_… or secret_…',
    tokenName: 'internal integration token',
    helpText:
      'notion.so/my-integrations → New integration → copy the Internal Integration Secret, then share the target page/database with it.',
  },
];

export function AccountIntegrationsRoute() {
  const connections = useQuery(api.integrations.listConnections, {});

  return (
    <AccountLayout active="integrations">
      <Page>
        <PageHeader
          title="Integrations"
          description={
            'Connect the git hosts your code is on, and the trackers and docs you plan in. ' +
            'Proposals can publish straight to a connected tool, or you can copy them as Markdown.'
          }
        />

        <div>
          <SettingsSection
            title="AI provider"
            help={anthropicKeySectionHelp(runtimeConfig().localMode)}
          >
            <AnthropicKeyPanel />
          </SettingsSection>


          <GithubAccessSection />

          <FigmaAccessSection />

          <GitlabSection />

          <GitHostsSection />

          <SettingsSection
            title="Publish destinations"
            help="Where an agent can post a project's implementation plan. Tokens are stored encrypted; only the last 4 characters are shown back."
          >
            <div>
              {PROVIDERS.map((meta, idx) => (
                <ConnectionRow
                  key={meta.provider}
                  meta={meta}
                  connected={connections?.find((c) => c.provider === meta.provider) ?? null}
                  loading={connections === undefined}
                  divider={idx < PROVIDERS.length - 1}
                />
              ))}
            </div>
          </SettingsSection>
        </div>
      </Page>
    </AccountLayout>
  );
}

// "Figma" section: the Import-from-Figma connection. Two routes. With a Figma
// OAuth app configured on this server, Connect asks the server for an
// authorize URL and navigates there; Figma redirects back to
// /api/figma/oauth-callback. Without one (or by choice), the user pastes a
// personal access token, which `figma.connectFigmaWithToken` checks against
// GET /v1/me before storing.
function FigmaAccessSection() {
  const connection = useQuery(api.figma.getFigmaConnection, {});
  const options = useQuery(api.figma.getFigmaConnectOptions, {});
  const startConnect = useAction(api.figma.startFigmaConnect);
  const connectWithToken = useAction(api.figma.connectFigmaWithToken);
  const disconnect = useMutation(api.figma.disconnectFigma);
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const handleConnect = async () => {
    setBusy(true);
    clearError();
    try {
      // Full origin URL so it passes the server-side editor-origin allowlist.
      const redirectTo = `${window.location.origin}/account/integrations`;
      const authorizeUrl = await startConnect({ redirectTo });
      window.location.href = authorizeUrl;
    } catch (e) {
      handleError(e, 'Could not start Figma connection');
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    clearError();
    try {
      await disconnect({});
    } catch (e) {
      handleError(e, 'Could not disconnect Figma');
    } finally {
      setBusy(false);
    }
  };

  const loading = connection === undefined || options === undefined;

  return (
    <SettingsSection
      title="Figma"
      help="Import frames from a Figma file into a project. Statecraft only reads your files."
    >
      {loading ? null : connection ? (
        <IntegrationRow
          icon={<MonogramGlyph letter="F" />}
          title="Figma"
          tag={connection.kind === 'pat' ? 'Token' : undefined}
          badge={<StatusDot tone="success" emphasis>Connected</StatusDot>}
          subtitle={
            <>
              {connection.handle}
              {connection.email ? ` (${connection.email})` : ''}
            </>
          }
          actions={
            <Button size="sm" onClick={handleDisconnect} disabled={busy}>
              {busy ? 'Disconnecting…' : 'Disconnect'}
            </Button>
          }
        >
          {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
        </IntegrationRow>
      ) : (
        <div>
          {options.oauth ? (
            <IntegrationRow
              divider
              icon={<MonogramGlyph letter="F" />}
              title="Figma"
              subtitle="Sign in to Figma to give Statecraft read access."
              actions={
                <Button size="sm" variant="primary" onClick={handleConnect} disabled={busy}>
                  {busy ? 'Redirecting…' : 'Connect Figma'}
                </Button>
              }
            >
              {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
            </IntegrationRow>
          ) : null}
          <TokenConnectRow
            title="Connect Figma with a token"
            subtitle="Use a Figma personal access token."
            placeholder="figd_…"
            help="In Figma, go to Settings → Security → Personal access tokens. Give it read access to current user, file content and file metadata."
            onConnect={async (token) => {
              await connectWithToken({ token });
            }}
            errorTitle="Could not connect Figma"
          />
        </div>
      )}
    </SettingsSection>
  );
}

// A folded "paste a token" row: a Connect button that opens an input, checks
// the token on the server, and closes on success.
function TokenConnectRow({
  title,
  subtitle,
  placeholder,
  help,
  onConnect,
  errorTitle,
  divider,
}: {
  title: string;
  subtitle: string;
  placeholder: string;
  help: string;
  onConnect: (token: string) => Promise<void>;
  errorTitle: string;
  divider?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const submit = async () => {
    setBusy(true);
    clearError();
    try {
      await onConnect(value.trim());
      setValue('');
      setOpen(false);
    } catch (e) {
      handleError(e, errorTitle);
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <IntegrationRow
        divider={divider}
        title={title}
        subtitle={subtitle}
        actions={
          <Button size="sm" onClick={() => setOpen(true)}>
            Connect
          </Button>
        }
      />
    );
  }

  return (
    <IntegrationRow divider={divider} title={title} subtitle={subtitle}>
      <Stack gap={3}>
        <Row gap={2} wrap>
          <Stack grow minWidth={240}>
            <Input
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={placeholder}
              autoComplete="off"
            />
          </Stack>
          <Button variant="primary" onClick={() => void submit()} disabled={busy || value.trim().length < 8}>
            {busy ? 'Checking…' : 'Connect'}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setValue('');
              clearError();
              setOpen(false);
            }}
            disabled={busy}
          >
            Cancel
          </Button>
        </Row>
        <Text as="p" size="sm" tone="secondary" lineHeight="normal">
          {help}
        </Text>
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </IntegrationRow>
  );
}

// The GitHub token row inside "GitHub access": connected state, or the folded
// paste form.
function GithubTokenRow({ divider }: { divider?: boolean }) {
  const tokenConnection = useQuery(api.gitConnections.getGithubTokenConnection, {});
  const addToken = useAction(api.gitConnections.addGithubTokenConnection);
  const deleteConnection = useMutation(api.gitConnections.deleteConnection);
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  if (tokenConnection === undefined) return null;

  if (tokenConnection) {
    return (
      <IntegrationRow
        divider={divider}
        icon={<GitHubGlyph />}
        title={tokenConnection.label}
        tag="Token"
        badge={
          tokenConnection.requiresReconnect ? (
            <Text size="xs" tone="error" weight="medium">
              Needs replacing
            </Text>
          ) : (
            <StatusDot tone="success" emphasis>Connected</StatusDot>
          )
        }
        subtitle={
          <>
            Token ending <code>…{tokenConnection.last4}</code>
          </>
        }
        actions={
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              clearError();
              try {
                await deleteConnection({ id: tokenConnection.id });
              } catch (e) {
                handleError(e, 'Could not remove the GitHub token');
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Removing…' : 'Remove'}
          </Button>
        }
      >
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </IntegrationRow>
    );
  }

  return (
    <TokenConnectRow
      divider={divider}
      title="Connect GitHub with a token"
      subtitle="Use a GitHub personal access token."
      placeholder="github_pat_…"
      help="Create a fine-grained token with read access to contents. To send work back as pull requests and plans as issues, give it write access to contents, pull requests, and issues."
      onConnect={async (token) => {
        await addToken({ token });
      }}
      errorTitle="Could not connect GitHub"
    />
  );
}

function ConnectionRow({
  meta,
  connected,
  loading,
  divider,
}: {
  meta: ProviderMeta;
  connected: { provider: string; label: string; last4: string } | null;
  loading: boolean;
  divider?: boolean;
}) {
  const connect = useAction(api.integrations.connect);
  const disconnect = useMutation(api.integrations.disconnect);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  // The token input stays folded behind a "Connect" button until asked for, so
  // an unconnected row is just a name + blurb + one right-aligned action.
  const [open, setOpen] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const handleConnect = async () => {
    setBusy(true);
    clearError();
    try {
      await connect({ provider: meta.provider, token: value.trim() });
      setValue('');
      setOpen(false);
    } catch (e) {
      handleError(e, `Could not connect ${meta.name}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    clearError();
    try {
      await disconnect({ provider: meta.provider });
    } catch (e) {
      handleError(e, `Could not disconnect ${meta.name}`);
    } finally {
      setBusy(false);
    }
  };

  // Connected: a green status badge and a Disconnect action.
  if (connected) {
    return (
      <IntegrationRow
        divider={divider}
        icon={<MonogramGlyph letter={meta.name.charAt(0)} />}
        title={meta.name}
        badge={
          <StatusDot tone="success" emphasis>Connected</StatusDot>
        }
        subtitle={
          <>
            token ending <code>…{connected.last4}</code> · {connected.label}
          </>
        }
        actions={
          <Button size="sm" onClick={handleDisconnect} disabled={busy}>
            {busy ? 'Disconnecting…' : 'Disconnect'}
          </Button>
        }
      >
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </IntegrationRow>
    );
  }

  // Not connected, folded: blurb + a Connect button that reveals the token input.
  if (!open) {
    return (
      <IntegrationRow
        divider={divider}
        title={meta.name}
        subtitle={meta.blurb}
        actions={
          <Button size="sm" onClick={() => setOpen(true)} disabled={loading}>
            Connect
          </Button>
        }
      />
    );
  }

  // Not connected, open: the token input.
  return (
    <IntegrationRow divider={divider} title={meta.name} subtitle={meta.blurb}>
      <Stack gap={3}>
        <Row gap={2} wrap>
          <Stack grow minWidth={240}>
            <Input
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={meta.placeholder}
              autoComplete="off"
            />
          </Stack>
          <Button variant="primary" onClick={handleConnect} disabled={busy || value.trim().length < 8}>
            {busy ? 'Connecting…' : 'Connect'}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setValue('');
              clearError();
              setOpen(false);
            }}
            disabled={busy}
          >
            Cancel
          </Button>
        </Row>
        <Text as="p" size="sm" tone="secondary" lineHeight="normal">
          Paste a {meta.name} {meta.tokenName}. {meta.helpText}
        </Text>
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </IntegrationRow>
  );
}

// "GitHub access" section: installations of this server's GitHub App, if it
// has one, and the user's GitHub token. The App goes first wherever it covers
// a repo (backend/lib/gitCredential.ts); the token covers the rest. A server
// with no GitHub App shows only the token.
function GithubAccessSection() {
  const installations = useQuery(api.users.listGithubInstallations);
  const appMeta = useQuery(api.users.githubAppMeta);
  const loading = installations === undefined || appMeta === undefined;
  const hasApp = !!appMeta?.slug;
  // After install, GitHub loops the user back here (to the Integrations page).
  const installUrl = appMeta?.slug
    ? `${appMeta?.webUrl ?? 'https://github.com'}/apps/${appMeta.slug}/installations/new?state=${encodeURIComponent('/account/integrations')}`
    : null;
  return (
    <SettingsSection
      title="GitHub access"
      help={
        hasApp
          ? 'Repository access for imports, plans and pull requests. An App install gives short-lived access to the repositories you select. A token is used where no install covers the repository.'
          : 'Repository access for imports, plans and pull requests. Public repositories work without it.'
      }
    >
      {loading ? null : (
        <Stack gap={4}>
          <div>
            {installations.map((i) => {
              const manageUrl =
                i.accountType === 'Organization'
                  ? `${appMeta?.webUrl ?? 'https://github.com'}/organizations/${i.accountLogin}/settings/installations/${i.installationId}`
                  : `${appMeta?.webUrl ?? 'https://github.com'}/settings/installations/${i.installationId}`;
              const modeLabel =
                i.repositorySelection === 'all'
                  ? 'All repositories'
                  : i.repositoryCount != null
                    ? `${i.repositoryCount} selected ${i.repositoryCount === 1 ? 'repository' : 'repositories'}`
                    : 'Selected repositories';
              return (
                <IntegrationRow
                  key={i.installationId}
                  divider
                  icon={<GitHubGlyph />}
                  title={i.accountLogin}
                  tag={i.accountType === 'Organization' ? 'Organization' : 'Personal'}
                  badge={
                    i.suspended ? (
                      <Text size="xs" tone="error" weight="medium">
                        Suspended
                      </Text>
                    ) : null
                  }
                  subtitle={modeLabel}
                  actions={
                    <Button asChild size="sm">
                      <a href={manageUrl} target="_blank" rel="noreferrer">
                        Manage on GitHub
                      </a>
                    </Button>
                  }
                />
              );
            })}
            {installUrl ? (
              <IntegrationRow
                divider
                icon={<GitHubGlyph />}
                title="GitHub App"
                subtitle={
                  installations.length === 0
                    ? 'Install the App and choose which repositories it can see.'
                    : 'Install on another account or organisation.'
                }
                actions={
                  <Button asChild size="sm" variant={installations.length === 0 ? 'primary' : undefined}>
                    <a href={installUrl} target="_blank" rel="noreferrer">
                      Install GitHub App
                    </a>
                  </Button>
                }
              />
            ) : null}
            <GithubTokenRow />
          </div>
        </Stack>
      )}
    </SettingsSection>
  );
}
