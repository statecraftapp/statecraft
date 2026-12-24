import { useEffect, useMemo, useState } from 'react';
import { useAction, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { RepoComboboxEntry } from './RepoCombobox';

// GitHub repo access for a typed `owner/name`, shared by the GitHub repo
// pickers (journey import, DS import, `GithubRepoField`).
//
// Two ways in, matching `backend/lib/gitCredential.ts`: a GitHub App install on
// the repo owner, or the user's GitHub personal access token. The install goes
// first. The token stands in when no install covers the owner, which is the
// normal case on a server with no GitHub App (`githubAppMeta.slug` null).

/** Where to send someone who has no access yet: the App, or Integrations. */
export type GithubConnectHint =
  | { kind: 'install'; url: string }
  | { kind: 'token'; url: string };

export const GITHUB_TOKEN_SETTINGS_PATH = '/account/integrations';

export function useGithubRepoAccess(repoSpec: string) {
  const installations = useQuery(api.users.listGithubInstallations);
  const appMeta = useQuery(api.users.githubAppMeta);
  const tokenConnection = useQuery(api.gitConnections.getGithubTokenConnection, {});
  const listInstallationRepos = useAction(api.users.listInstallationRepos);
  const listTokenRepos = useAction(api.gitConnections.listGithubTokenRepos);

  const repoOwner = repoSpec.includes('/') ? repoSpec.split('/')[0].trim() : '';
  const installForOwner = installations?.find(
    (i) => i.accountLogin.toLowerCase() === repoOwner.toLowerCase(),
  );
  const hasToken = !!tokenConnection && !tokenConnection.requiresReconnect;
  const loading =
    installations === undefined || appMeta === undefined || tokenConnection === undefined;

  // The install whose repos to list: the owner's, else the first one, unless a
  // token can cover an owner no install does.
  const activeInstall =
    installForOwner ?? (hasToken && repoOwner ? null : (installations?.[0] ?? null));
  const listFrom: 'install' | 'token' | null =
    activeInstall && !activeInstall.suspended ? 'install' : hasToken ? 'token' : null;

  const needsInstall =
    !loading &&
    !hasToken &&
    (installations.length === 0 || (!!repoOwner && !installForOwner));
  const ready = (!!installForOwner && !installForOwner.suspended) || hasToken ||
    (!repoOwner && !!activeInstall && !activeInstall.suspended);

  const connectHint: GithubConnectHint | null = !needsInstall
    ? null
    : appMeta?.slug
      ? {
          kind: 'install',
          url: `${appMeta?.webUrl ?? 'https://github.com'}/apps/${appMeta.slug}/installations/new?state=${encodeURIComponent(
            window.location.pathname + window.location.search,
          )}`,
        }
      : { kind: 'token', url: GITHUB_TOKEN_SETTINGS_PATH };

  const listKey =
    listFrom === 'install' && activeInstall
      ? `install:${activeInstall.installationId}`
      : listFrom === 'token'
        ? 'token'
        : null;

  const [repos, setRepos] = useState<RepoComboboxEntry[] | null>(null);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!listKey || listKey === loadedKey) return;
    setReposLoading(true);
    setReposError(null);
    setRepos(null);
    setLoadedKey(listKey);
    const load =
      listKey === 'token' || !activeInstall
        ? listTokenRepos({})
        : listInstallationRepos({ installationId: activeInstall.installationId });
    load
      .then((data) => {
        setRepos(
          data.map((r) => ({ fullName: r.fullName, private: r.private, language: r.language ?? null })),
        );
      })
      .catch((err) => {
        setReposError(err instanceof Error ? err.message : 'Could not load repositories');
      })
      .finally(() => setReposLoading(false));
  }, [listKey, loadedKey, activeInstall, listInstallationRepos, listTokenRepos]);

  const filteredRepos = useMemo(() => {
    if (!repos) return [] as RepoComboboxEntry[];
    const q = repoSpec.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter((r) => r.fullName.toLowerCase().includes(q));
  }, [repos, repoSpec]);

  const manageUrl =
    listFrom === 'install' && activeInstall
      ? activeInstall.accountType === 'Organization'
        ? `${appMeta?.webUrl ?? 'https://github.com'}/organizations/${activeInstall.accountLogin}/settings/installations/${activeInstall.installationId}`
        : `${appMeta?.webUrl ?? 'https://github.com'}/settings/installations/${activeInstall.installationId}`
      : null;

  return {
    installations,
    repoOwner,
    hasToken,
    loading,
    needsInstall,
    /** Repo autocomplete is available (an install or a token). */
    pickerReady: listFrom !== null,
    /** The typed repo is covered by an install or a token. */
    ready,
    connectHint,
    repos,
    filteredRepos,
    reposLoading,
    reposError,
    manageUrl,
  };
}
