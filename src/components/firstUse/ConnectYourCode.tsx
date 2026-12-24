import { useState } from 'react';
import { useMutation, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { InlineAnthropicKeyGate } from '../account/InlineAnthropicKeyGate';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import { RepoUrlFields } from '../git/RepoUrlFields';
import { EMPTY_REPO_URL, isRepoUrl } from '../git/repoUrl';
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
  onUsePlainHtml,
  onStarted,
}: {
  workspaceId: Id<'workspaces'>;
  source: Extract<ImportSource, 'github' | 'gitlab' | 'git'>;
  onBack: () => void;
  onNoAdmin: () => void;
  onUsePlainHtml?: () => void;
  onStarted: (runId: string) => void;
}) {
  const create = useMutation(api.designSystemImports.create);
  const { loading: keyLoading, ready: keyReady } = useAnthropicKeyReady();
  const { byId, gitlabConnections, otherConnections } = useImportSources();
  const { error, handleError, setError, clearError } = useErrorState();

  const [repo, setRepo] = useState(EMPTY_REPO_URL);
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

    if (!isRepoUrl(repo.url)) {
      setError({
        code: 'VALIDATION',
        title: 'Check the repository',
        message: 'Enter the full address, for example https://github.com/acme/ui.',
      });
      return;
    }

    setSubmitting(true);
    try {
      const { runId } = await create({
        workspaceId,
        repoUrl: { url: repo.url.trim(), branch: repo.branch.trim() || undefined },
      });
      onStarted(runId);
    } catch (err) {
      handleError(err, "Could not start the import");
      setSubmitting(false);
    }
  };

  return (
    <FirstUseShell
      heading="Where are your components?"
      lede="Give the repository's address. If your library is a package inside a monorepo, the agent finds it."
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

        <RepoUrlFields value={repo} onChange={setRepo} />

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
          onUsePlainHtml={onUsePlainHtml}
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
