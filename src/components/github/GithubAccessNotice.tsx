import { Button, Notice, TextLink } from '../../ui';
import { GITHUB_TOKEN_SETTINGS_PATH, type GithubConnectHint } from './useGithubRepoAccess';

// The "private repo?" notice on the import forms. Public repos clone with no
// access at all, so this is a hint, never a gate. It offers the GitHub App when
// the server has one, and a GitHub token either way.
export function GithubAccessNotice({
  hint,
  repoOwner,
  noAccessYet,
}: {
  hint: GithubConnectHint;
  repoOwner: string;
  /** True when the user has no install and no token at all. */
  noAccessYet: boolean;
}) {
  const title = noAccessYet ? 'Importing a private repository?' : `"${repoOwner}" is not connected`;
  return (
    <Notice
      tone="accent"
      icon="gitBranch"
      title={title}
      action={
        hint.kind === 'install' ? (
          <Button asChild variant="primary" size="sm">
            <a href={hint.url} target="_blank" rel="noreferrer">
              Install GitHub App
            </a>
          </Button>
        ) : (
          <Button asChild variant="primary" size="sm">
            <a href={hint.url}>Add a GitHub token</a>
          </Button>
        )
      }
    >
      {hint.kind === 'install' ? (
        <>
          Install the GitHub App on its owner, or{' '}
          <TextLink href={GITHUB_TOKEN_SETTINGS_PATH}>add a GitHub token</TextLink>. Public repositories work
          without either. Enter <code>owner/name</code> and start.
        </>
      ) : (
        <>
          Add a GitHub token under Account → Integrations. Public repositories work without one.
          Enter <code>owner/name</code> and start.
        </>
      )}
    </Notice>
  );
}
