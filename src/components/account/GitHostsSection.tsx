import { useState } from 'react';
import { useAction, useMutation, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { useGitlabConnect } from '../git/useGitlabConnect';
import { IntegrationRow, GitLabGlyph, GitServerGlyph } from './integrationRows';
import { Button, Callout, Card, Checkbox, Field, Input, Row, SettingsSection, Stack, Text } from '../../ui';

// Account -> Integrations sections for non-GitHub git hosts (GitLab, Gitea,
// Bitbucket, etc.):
// - `GitlabSection`: GitLab OAuth (for `GITLAB_URL`) and PAT form.
// - `GitHostsSection`: generic HTTPS git servers via PAT.

export function GitlabSection() {
  const connections = useQuery(api.gitConnections.listConnections, {});
  const gitlabConnections = connections?.filter((c) => c.provider === 'gitlab') ?? [];
  // OAuth sign-in is only shown when this server has a GitLab OAuth app configured.
  const options = useQuery(api.gitConnections.getGitlabConnectOptions, {});

  return (
    <SettingsSection title="GitLab" help="Repo access for imports, plans, and merge requests.">
      <div>
        {gitlabConnections.map((c) => (
          <ConnectedHostCard key={c.id} connection={c} divider />
        ))}
        {options?.oauth === true && <GitlabConnectRow host={options.host} divider />}
        <AddHostForm provider="gitlab" />
      </div>
    </SettingsSection>
  );
}

export function GitHostsSection() {
  const connections = useQuery(api.gitConnections.listConnections, {});
  const genericConnections = connections?.filter((c) => c.provider === 'generic') ?? [];

  return (
    <SettingsSection title="Other git hosts" help="Gitea, Bitbucket, or any git server reachable over HTTPS.">
      <Stack gap={4}>
        <ReadOnlyNote />
        <div>
          {genericConnections.map((c) => (
            <ConnectedHostCard key={c.id} connection={c} divider />
          ))}
          <AddHostForm provider="generic" />
        </div>
      </Stack>
    </SettingsSection>
  );
}

// Generic hosts are read-only (cloning, imports, plans); PR/MR creation
// requires a host REST API (currently GitHub or GitLab).
function ReadOnlyNote() {
  return (
    <Callout
      tone="accent"
      size="sm"
      title={<Text weight="medium">Read-only</Text>}
      note={
        <>
          These hosts can be <b>read</b> — importing journeys and design systems, and
          grounding a Markdown, Linear or Notion plan in the code. They can’t be
          written to: opening a pull or merge request, filing an issue, or reviewing a
          change all need the host’s own API, which today means GitHub or GitLab.
        </>
      }
    />
  );
}

// OAuth sign-in only covers the server's configured `GITLAB_URL`.
function GitlabConnectRow({ host, divider }: { host: string; divider?: boolean }) {
  const { connect, busy, error, clearError } = useGitlabConnect();

  return (
    <IntegrationRow
      divider={divider}
      title={host}
      subtitle="Sign in with GitLab instead of pasting a token. Read access covers imports and implementation plans; opening merge requests needs a wider authorization, which we ask for separately."
      actions={
        <Button size="sm" onClick={() => void connect('read')} disabled={busy}>
          {busy ? 'Opening GitLab…' : 'Connect GitLab'}
        </Button>
      }
    >
      {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
    </IntegrationRow>
  );
}

function ConnectedHostCard({
  connection,
  divider,
}: {
  connection: {
    id: Id<'gitConnections'>;
    provider: 'gitlab' | 'generic';
    host: string;
    label: string;
    last4: string;
    scopeKind: 'host' | 'repo';
    repoPath?: string;
    grantedScope: 'read' | 'write';
    grantedPermissions?: string[];
    requiresReconnect: boolean;
  };
  divider?: boolean;
}) {
  const deleteConnection = useMutation(api.gitConnections.deleteConnection);
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const {
    connect,
    busy: connectBusy,
    error: connectError,
    clearError: clearConnectError,
  } = useGitlabConnect();
  // OAuth actions only apply when this connection targets the server's configured GitLab host.
  const gitlabOptions = useQuery(api.gitConnections.getGitlabConnectOptions, {});
  const canUseOAuth =
    connection.provider === 'gitlab' &&
    gitlabOptions?.oauth === true &&
    connection.host === gitlabOptions.host;
  const tokenHint =
    connection.provider !== 'gitlab' || canUseOAuth
      ? null
      : connection.requiresReconnect
        ? 'This token no longer works. Disconnect it, then add a new token.'
        : connection.grantedScope === 'read'
          ? 'To open merge requests, disconnect this token and add one with the api scope.'
          : null;

  const handleDelete = async () => {
    setBusy(true);
    clearError();
    try {
      await deleteConnection({ id: connection.id });
    } catch (e) {
      handleError(e, `Could not disconnect ${connection.host}`);
    } finally {
      setBusy(false);
    }
  };

  const scopeLabel =
    connection.scopeKind === 'repo' && connection.repoPath
      ? `Only ${connection.repoPath}`
      : 'All repositories you can reach';

  // Only shown when token permissions were introspected from GitLab.
  const capabilityLabel = connection.grantedPermissions?.length
    ? connection.grantedPermissions.some((p) => p.startsWith('create_'))
      ? 'Read and write'
      : 'Read-only'
    : null;

  return (
    <IntegrationRow
      divider={divider}
      icon={connection.provider === 'gitlab' ? <GitLabGlyph /> : <GitServerGlyph />}
      title={connection.host}
      tag={connection.provider === 'gitlab' ? 'GitLab' : 'Git'}
      badge={
        connection.requiresReconnect ? (
          <Text size="xs" tone="error" weight="medium">
            Needs reconnecting
          </Text>
        ) : null
      }
      subtitle={
        <>
          {scopeLabel}
          {capabilityLabel ? ` · ${capabilityLabel}` : ''} · {connection.label} · token ending{' '}
          <code>…{connection.last4}</code>
        </>
      }
      actions={
        <>
          {/* Reconnect preserves the existing scope so a write grant isn't downgraded to read. */}
          {canUseOAuth && connection.requiresReconnect ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void connect(connection.grantedScope)}
              disabled={connectBusy}
            >
              {connectBusy ? 'Opening GitLab…' : 'Reconnect'}
            </Button>
          ) : canUseOAuth && connection.grantedScope === 'read' ? (
            <Button size="sm" onClick={() => void connect('write')} disabled={connectBusy}>
              {connectBusy ? 'Opening GitLab…' : 'Allow merge requests'}
            </Button>
          ) : null}
          <Button size="sm" onClick={handleDelete} disabled={busy}>
            {busy ? 'Disconnecting…' : 'Disconnect'}
          </Button>
        </>
      }
    >
      {tokenHint ? (
        <Text as="p" size="xs" tone="secondary">
          {tokenHint}
        </Text>
      ) : null}
      {error || connectError ? (
        <ErrorBanner
          error={error ?? connectError}
          onDismiss={error ? clearError : clearConnectError}
          compact
        />
      ) : null}
    </IntegrationRow>
  );
}

function AddHostForm({ provider, divider }: { provider: 'gitlab' | 'generic'; divider?: boolean }) {
  const addPatConnection = useAction(api.gitConnections.addPatConnection);
  const [host, setHost] = useState('');
  const [token, setToken] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [tokenUsername, setTokenUsername] = useState('');
  const [repoScoped, setRepoScoped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const canSubmit =
    !busy && host.trim().length > 0 && token.trim().length >= 8 && repoPath.trim().length > 0;

  const resetForm = () => {
    setHost('');
    setToken('');
    setRepoPath('');
    setTokenUsername('');
    setRepoScoped(false);
    clearError();
  };

  const handleCancel = () => {
    resetForm();
    setOpen(false);
  };

  const handleConnect = async () => {
    setBusy(true);
    clearError();
    try {
      await addPatConnection({
        host: host.trim(),
        token: token.trim(),
        provider,
        tokenUsername: tokenUsername.trim() || undefined,
        scopeKind: repoScoped ? 'repo' : 'host',
        repoPath: repoPath.trim(),
      });
      setHost('');
      setToken('');
      setRepoPath('');
      setTokenUsername('');
      setRepoScoped(false);
      setOpen(false);
    } catch (e) {
      handleError(e, 'Could not connect that host');
    } finally {
      setBusy(false);
    }
  };

  const title = provider === 'gitlab' ? 'GitLab access token' : 'Connect a host';

  if (!open) {
    const desc =
      provider === 'gitlab'
        ? 'Connect gitlab.com or a GitLab server you host yourself with an access token.'
        : 'Gitea, Bitbucket, or another git server, via an access token.';
    const buttonLabel = provider === 'gitlab' ? 'Add with a token' : 'Add a host';
    return (
      <IntegrationRow
        divider={divider}
        title={title}
        subtitle={desc}
        actions={
          <Button size="sm" onClick={() => setOpen(true)}>
            {buttonLabel}
          </Button>
        }
      />
    );
  }

  return (
    <IntegrationRow divider={divider} title={title}>
      <Stack gap={4}>
        <Stack gap={3}>
          <Field label="Host" labelStyle="sentence">
            <Input
              type="text"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder={provider === 'gitlab' ? 'gitlab.example.com' : 'git.example.com'}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>

          <Field label="Access token" labelStyle="sentence">
            <Input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={provider === 'gitlab' ? 'glpat-…' : 'access token'}
              autoComplete="off"
            />
          </Field>

          {provider === 'gitlab' ? <GitlabPermissionsHelp /> : null}

          <Field
            label="Username"
            labelStyle="sentence"
            hint={
              provider === 'gitlab'
                ? 'Leave blank — GitLab authenticates with the token alone.'
                : 'Only if your host wants one alongside the token (Bitbucket app passwords, some Gitea setups).'
            }
          >
            <Input
              type="text"
              value={tokenUsername}
              onChange={(e) => setTokenUsername(e.target.value)}
              placeholder="optional"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>

          <Checkbox
            checked={repoScoped}
            onChange={(e) => setRepoScoped(e.target.checked)}
            label={
              <span>
                This token only covers one repository
                <Text tone="secondary"> (a project or deploy token)</Text>
              </span>
            }
          />

          <Field
            label="Repository"
            labelStyle="sentence"
            hint={
              repoScoped
                ? 'The one repository this token grants access to.'
                : "We verify the token by actually fetching from a repository before storing it, so name one you expect it to reach. Nested groups are fine — group/subgroup/project."
            }
          >
            <Input
              type="text"
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="group/subgroup/project"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </Stack>

        <Stack gap={3}>
          <Row gap={2}>
            <Button variant="primary" onClick={handleConnect} disabled={!canSubmit}>
              {busy ? 'Verifying…' : 'Connect'}
            </Button>
            <Button variant="ghost" onClick={handleCancel} disabled={busy}>
              Cancel
            </Button>
          </Row>

          <Text as="p" size="sm" tone="secondary" lineHeight="normal">
            A token is a long-lived credential you hand to Statecraft — unlike the GitHub
            App, whose access is short-lived and revoked on GitHub. Scope it as narrowly
            as your host allows: read access to the repositories you actually want to
            import. It’s stored encrypted, and only the last 4 characters are ever shown
            back.
          </Text>

          {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
        </Stack>
      </Stack>
    </IntegrationRow>
  );
}

// Labelled with GitLab's UI names ("Resource: Action") rather than wire names
// so users can search for them in GitLab's token permission filter.
const GITLAB_PERMISSION_GROUPS: Array<{ what: string; perms: string }> = [
  {
    what: 'Import journeys and design systems, and ground plans in the code',
    perms: 'Code: Download',
  },
  {
    what: 'Open merge requests',
    perms:
      'Commit: Create · Branch: Read · Repository: Read · Merge Request: Read, Create, Update',
  },
  { what: 'File issues from a plan', perms: 'Work Item: Read, Create, Update' },
  {
    what: 'Review merge requests from CI',
    perms: 'Merge Request: Read (plus Code: Download)',
  },
];

function GitlabPermissionsHelp() {
  return (
    <Card tone="quiet" paddingY={3} paddingX={3.5}>
      <Stack gap={2.5}>
        <Stack gap={2}>
          <Text as="div" size="sm" weight="medium">
            Which permissions to give it
          </Text>
          <Text as="p" size="xs" tone="secondary" lineHeight="normal">
            On GitLab 19.2 and later, generate a <b>fine-grained token</b> and set{' '}
            <b>Group and project access</b> to just the projects you want Statecraft
            to see. Then add only what you need:
          </Text>
        </Stack>
        <Stack as="dl" gap={2}>
          {GITLAB_PERMISSION_GROUPS.map((g) => (
            <Stack key={g.what} gap={0.5}>
              <Text as="dt" size="xs" weight="medium">{g.what}</Text>
              <Text as="dd" size="xs" tone="secondary">
                <code>{g.perms}</code>
              </Text>
            </Stack>
          ))}
        </Stack>
        <Text as="p" size="xs" tone="secondary" lineHeight="normal">
          Older GitLab has no fine-grained tokens: on 18.10–19.1 they're in beta,
          and before that use a classic token with <code>read_api</code> +{' '}
          <code>read_repository</code>, or <code>api</code> if you want merge
          requests. Both still work here.
        </Text>
      </Stack>
    </Card>
  );
}
