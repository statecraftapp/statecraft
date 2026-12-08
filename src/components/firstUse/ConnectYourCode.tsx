import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { InlineAnthropicKeyGate } from '../account/InlineAnthropicKeyGate';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { GitHostSourceFields, toGitRepoSource } from '../git/GitHostSourceFields';
import { GithubRepoField } from '../github/GithubRepoField';
import { SourceConnectPanel } from '../git/SelectedSourceBar';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  useImportSources,
  type ImportSource,
} from '../git/importSources';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { FirstUseShell } from './FirstUseShell';
import { Button, Card, GroupedList, Row, Stack, Text } from '../../ui';
import { ChoiceRow } from '../../ui/FirstUse/FirstUse';


/**
 * The repo arm of first use. GitHub, GitLab and "other git host" share this
 * screen — they differ only in which credential fills the field, and nothing
 * else about the step changes, so three screens would have been three copies.
 *
 * The permission paragraph sits here, before the redirect, because the
 * provider's consent screen is not a reading surface: people grant scopes
 * unread, and individual descriptions are understood better than grouped
 * names. It states the grant (read AND write) and then what is done with it —
 * claiming Statecraft only reads would be false, since the export agent opens
 * pull requests and the proposal agent opens issues.
 */
export function ConnectYourCode({
  workspaceId,
  source,
  onBack,
  onNoAdmin,
  onPickLibrary,
  onStarted,
}: {
  workspaceId: Id<'workspaces'>;
  source: Extract<ImportSource, 'github' | 'gitlab' | 'git'>;
  onBack: () => void;
  onNoAdmin: () => void;
  onPickLibrary?: () => void;
  onStarted: (runId: string) => void;
}) {
  const create = useMutation(api.designSystemImports.create);
  const { loading: keyLoading, ready: keyReady } = useAnthropicKeyReady();
  const { byId, gitlabConnections, otherConnections } = useImportSources();
  const { error, handleError, setError, clearError } = useErrorState();

  const [repoSpec, setRepoSpec] = useState('');
  const [gitConnectionId, setGitConnectionId] = useState('');
  const [gitRepoPath, setGitRepoPath] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const isGithub = source === 'github';
  // A server with no GitHub App reaches GitHub through the user's own token.
  const appMeta = useQuery(api.users.githubAppMeta);
  const hasGithubApp = !!appMeta?.slug;
  const connections = source === 'gitlab' ? gitlabConnections : otherConnections;
  const connected = isGithub || connections.length > 0;

  const submit = async () => {
    if (submitting) return;
    clearError();

    let repoSource;
    if (isGithub) {
      const repo = repoSpec.trim();
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
        setError({
          code: 'VALIDATION',
          title: 'Check the repository',
          message: 'Enter it as owner/name, for example acme-corp/acme-web.',
        });
        return;
      }
      repoSource = { kind: 'github' as const, repo };
    } else {
      const picked = toGitRepoSource(connections, gitConnectionId, gitRepoPath);
      if (!picked) {
        setError({
          code: 'VALIDATION',
          title: 'Check the repository',
          message: 'Pick a connection and enter the project path.',
        });
        return;
      }
      repoSource = {
        kind: 'git' as const,
        host: picked.host,
        repoPath: picked.repoPath,
        connectionId: picked.connectionId,
      };
    }

    setSubmitting(true);
    try {
      const { runId } = await create({ workspaceId, repoSource });
      onStarted(runId);
    } catch (err) {
      handleError(err, "Could not start the import");
      setSubmitting(false);
    }
  };

  return (
    <FirstUseShell
      heading="Where are your components?"
      lede="Point at the repository. If your library is a package inside a monorepo, the agent finds it."
      onBack={onBack}
    >
      <Stack gap={6}>
        <GroupedList>
          <ChoiceRow
            mark={importSourceTile(source)}
            title={IMPORT_SOURCE_LABEL[source]}
            status={byId[source]?.status ?? ''}
          />
        </GroupedList>

        {!connected ? <SourceConnectPanel source={source} /> : null}

        {isGithub ? (
          // The product's repo picker, not a second one: it lists the repos of
          // whichever installation matches the owner being typed, and still
          // accepts a free-typed `owner/name` — which is how you reach a
          // public repo before installing the App anywhere. It also owns the
          // install nudge, including the `state` round-trip that returns to
          // this exact screen.
          <GithubRepoField
            value={repoSpec}
            onChange={setRepoSpec}
            installReason="You only need it for a private repository."
            autoFocus
          />
        ) : connections.length > 0 ? (
          // A fragment of fields, so it needs a block of its own here.
          <div>
            <GitHostSourceFields
              connections={connections}
              connectionId={gitConnectionId}
              onConnectionIdChange={setGitConnectionId}
              repoPath={gitRepoPath}
              onRepoPathChange={setGitRepoPath}
            />
          </div>
        ) : null}

        <Card tone="outline" padding={4} paddingX={4.5}>
          {isGithub ? (
            <Stack gap={2.5}>
              {hasGithubApp ? (
                <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
                  The app asks for read and write access to code, pull requests and
                  issues, on the repositories you pick. It cannot see a repository
                  you do not pick, or your other organisations.
                </Text>
              ) : (
                <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
                  For a private repository, add a GitHub token under Account →
                  Integrations. Statecraft can use only what the token allows.
                </Text>
              )}
              <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
                Importing only reads. It clones the repository and reads its files,
                branches and tags.
              </Text>
              <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
                Statecraft writes only when you send work back. That opens a pull
                request on a new branch, or an issue if you asked for a plan. It
                does not merge them.
              </Text>
            </Stack>
          ) : (
            <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
              Statecraft reads from any of these hosts. Sending changes back as a
              merge request works on GitHub and GitLab only — the others have no
              API for it.
            </Text>
          )}
        </Card>

        <InlineAnthropicKeyGate
          workspaceId={workspaceId}
          onPickLibrary={onPickLibrary}
        />

        <Stack gap={4}>
          {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
          <Row gap={4} wrap>
            <Button
              variant="primary"
              onClick={() => void submit()}
              disabled={submitting || keyLoading || !keyReady}
            >
              {submitting ? 'Starting…' : 'Start'}
            </Button>
            {isGithub ? (
              <Button variant="ghost" size="sm" onClick={onNoAdmin}>
                {hasGithubApp
                  ? 'I cannot install apps on my organisation'
                  : 'My organisation must approve my token'}
              </Button>
            ) : null}
          </Row>
        </Stack>
      </Stack>
    </FirstUseShell>
  );
}
