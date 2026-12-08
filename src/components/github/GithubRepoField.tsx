import { useEffect } from 'react';
import { RepoCombobox } from './RepoCombobox';
import { GITHUB_TOKEN_SETTINGS_PATH, useGithubRepoAccess } from './useGithubRepoAccess';
import { Card, FieldLabel, Stack, Text, TextLink } from '../../ui';

// Shared GitHub repo picker for the outbound modals (Propose #208 / Export
// #186) and first use. Extracts the install-gate + per-installation
// repo-autocomplete logic from journeyImport/ImportFromRepoForm so its callers
// stay thin. Unlike journey-import, the outbound flows REQUIRE a connected
// install (posting an issue / opening a PR needs write access), so the caller
// can gate submit on `onReadyChange`.
//
// `installReason` is why the install matters HERE, and the reason this is a
// prop rather than a sentence: the outbound flows cannot work at all without
// write access, while first use needs an install only for a private repository
// — a public one clones without one. Stating the outbound reason on the
// first-use screen would be false.
export function GithubRepoField({
  value,
  onChange,
  onReadyChange,
  installReason = 'Sending work back needs write access.',
  autoFocus = false,
}: {
  value: string;
  onChange: (v: string) => void;
  onReadyChange?: (ready: boolean) => void;
  installReason?: string;
  autoFocus?: boolean;
}) {
  const access = useGithubRepoAccess(value);
  const ghReady = access.ready && !access.needsInstall;

  useEffect(() => {
    onReadyChange?.(ghReady);
  }, [ghReady, onReadyChange]);

  return (
    <Stack gap={2}>
      <FieldLabel>Repository</FieldLabel>
      <RepoCombobox
        value={value}
        onChange={onChange}
        ghReady={access.pickerReady}
        repos={access.filteredRepos}
        totalCount={access.repos?.length ?? 0}
        loading={access.reposLoading}
        error={access.reposError}
        placeholder="owner/name (e.g. acme/webapp)"
        manageRepoAccessUrl={access.manageUrl}
        autoFocus={autoFocus}
      />
      {access.connectHint?.kind === 'install' ? (
        <Card tone="quiet" paddingY={2.5} paddingX={3}>
          <Text size="sm">
            The GitHub App is not installed on{' '}
            <strong>{access.repoOwner || 'that account'}</strong>. {installReason}{' '}
            <TextLink href={access.connectHint.url}>Install the GitHub App</TextLink> or{' '}
            <TextLink href={GITHUB_TOKEN_SETTINGS_PATH}>add a GitHub token</TextLink>.
          </Text>
        </Card>
      ) : access.connectHint?.kind === 'token' ? (
        <Card tone="quiet" paddingY={2.5} paddingX={3}>
          <Text size="sm">
            GitHub is not connected. {installReason}{' '}
            <TextLink href={access.connectHint.url}>Add a GitHub token</TextLink>.
          </Text>
        </Card>
      ) : null}
    </Stack>
  );
}
