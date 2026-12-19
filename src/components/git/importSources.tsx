import { useMemo } from 'react';
import { useQuery } from '../../../server/runtime/react';
import { GlobeIcon, LaptopIcon } from '@radix-ui/react-icons';
import { api } from '../../../convex/_generated/api';
import { canImportFolder, folderImportPlace } from '../../lib/folderImport';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { GithubMark, GitlabMark } from '../icons/HostMarks';
import { IconTile, Tag } from '../../ui';
import { useGitConnections, type GitConnectionSummary } from './GitHostSourceFields';

// Where an import's code comes from — the one description of the four sources,
// shared by the menu that picks one and the form that configures it.
//
// **GitLab being its own source is presentation only.** It narrows to
// `repoSource.kind: 'git'` at submit, differing from "Other git host" solely in
// which connections it offers. It earns the row because our support for it is a
// tier deeper (OAuth connect, project autocomplete, merge requests, MR review),
// but `.claude/docs/git-hosts.md` is emphatic that `kind` deliberately did not
// grow a provider field beside it, and nothing here reopens that.

export type ImportSource = 'github' | 'gitlab' | 'git' | 'folder';

export const IMPORT_SOURCE_ORDER: ImportSource[] = ['github', 'gitlab', 'git', 'folder'];

export function isImportSource(v: unknown): v is ImportSource {
  return typeof v === 'string' && (IMPORT_SOURCE_ORDER as string[]).includes(v);
}

export const IMPORT_SOURCE_LABEL: Record<ImportSource, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  git: 'Other git host',
  folder: 'Local folder',
};

export function importSourceMark(source: ImportSource, size = 20) {
  switch (source) {
    case 'github':
      return <GithubMark size={size} />;
    case 'gitlab':
      return <GitlabMark size={size} />;
    case 'git':
      return <GlobeIcon width={size} height={size} />;
    case 'folder':
      return <LaptopIcon width={size} height={size} />;
  }
}

/**
 * The source's mark on a tile, as a row's lead: GitHub on the inverse tile,
 * the rest on a grey well.
 */
export function importSourceTile(source: ImportSource, size = 36) {
  const mark = Math.round(size / 2);
  return (
    <IconTile size={size} tone={source === 'github' ? 'inverse' : 'well'}>
      {importSourceMark(source, mark)}
    </IconTile>
  );
}

/**
 * The end of a source row: a "Connected" pill when there is a working
 * credential or App install, "Not connected" when the source has none, and
 * nothing otherwise (GitHub without the App still works; a folder needs none).
 */
export function importSourceTrailing(row: ImportSourceState) {
  if (row.link === 'connected') {
    return (
      <Tag tone="success" pill>
        Connected
      </Tag>
    );
  }
  if (row.link === 'not-connected') return 'Not connected';
  return null;
}

export interface ImportSourceState {
  source: ImportSource;
  /** One line under the title: which account, or how to get one. */
  status: string;
  /**
   * `status` without its "not connected" clause, for a row that says that
   * separately at its end.
   */
  detail: string;
  /**
   * `connected`: a working credential or App install. `not-connected`: a host
   * source with no credential at all. `null` for everything else: GitHub with
   * no App (public repos still work), a credential that needs reconnecting
   * (the status says so), a folder.
   */
  link: 'connected' | 'not-connected' | null;
  /** False when picking it leads to a "connect first" state rather than a form. */
  connected: boolean;
  /** Local folder in the web editor: pickable nowhere, so not pickable at all. */
  disabled: boolean;
}

export interface ImportSources {
  rows: ImportSourceState[];
  byId: Record<ImportSource, ImportSourceState>;
  gitlabConnections: GitConnectionSummary[];
  otherConnections: GitConnectionSummary[];
  loading: boolean;
}

/** "gitlab.com · dominic" for one, "2 accounts" past that. */
function summarize(connections: GitConnectionSummary[]): string {
  if (connections.length === 1) {
    const c = connections[0];
    const needs = c.requiresReconnect ? ' — needs reconnecting' : '';
    return `${c.host}${c.label && c.label !== c.host ? ` · ${c.label}` : ''}${needs}`;
  }
  return `${connections.length} accounts connected`;
}

function linkOf(connections: GitConnectionSummary[]): ImportSourceState['link'] {
  if (connections.length === 0) return 'not-connected';
  return connections.some((c) => !c.requiresReconnect) ? 'connected' : null;
}

export function useImportSources(): ImportSources {
  const gitConnections = useGitConnections();
  const installations = useQuery(api.users.listGithubInstallations);
  const githubToken = useQuery(api.gitConnections.getGithubTokenConnection, {});
  const folderOk = canImportFolder();
  const localFirst = runtimeConfig().localMode && folderOk;

  return useMemo(() => {
    const gitlabConnections = (gitConnections ?? []).filter((c) => c.provider === 'gitlab');
    const otherConnections = (gitConnections ?? []).filter((c) => c.provider !== 'gitlab');
    const loading =
      gitConnections === undefined || installations === undefined || githubToken === undefined;
    // A GitHub token counts as connected, the same as an App install.
    const tokenLive = !!githubToken && !githubToken.requiresReconnect;
    const githubAccounts = [
      ...(installations ?? []).map((i) => i.accountLogin),
      ...(tokenLive ? [githubToken.label] : []),
    ];

    const folderRow: ImportSourceState = {
      source: 'folder',
      status: folderOk
        ? localFirst
          ? `Read directly from ${folderImportPlace()} — no Git account required`
          : `Read from ${folderImportPlace()}`
        : 'From a browser, use the terminal',
      detail: '',
      link: null,
      connected: folderOk,
      disabled: !folderOk,
    };

    const remoteRows: ImportSourceState[] = [
      {
        source: 'github',
        status: !installations || githubToken === undefined
          ? 'Checking…'
          : githubAccounts.length === 0
            ? // Not a blocker, and mustn't read like one: a public repo clones
              // anonymously, and the form says so too.
              githubToken?.requiresReconnect
              ? 'Token needs replacing. Public repos still work'
              : 'Not connected. Public repos still work'
            : githubAccounts.length === 1
              ? githubAccounts[0]
              : `${githubAccounts.length} accounts connected`,
        detail: '',
        link: githubAccounts.length > 0 ? 'connected' : null,
        // The App is never REQUIRED, so this source is always usable.
        connected: true,
        disabled: false,
      },
      {
        source: 'gitlab',
        status: gitlabConnections.length
          ? summarize(gitlabConnections)
          : 'gitlab.com or self-hosted — not connected',
        detail: gitlabConnections.length ? '' : 'gitlab.com or self-hosted',
        link: linkOf(gitlabConnections),
        connected: gitlabConnections.length > 0,
        disabled: false,
      },
      {
        source: 'git',
        status: otherConnections.length
          ? summarize(otherConnections)
          : 'Gitea, Bitbucket, self-hosted — not connected',
        detail: otherConnections.length ? '' : 'Gitea, Bitbucket, self-hosted',
        link: linkOf(otherConnections),
        connected: otherConnections.length > 0,
        disabled: false,
      },
    ];

    const noRemoteConnected =
      !loading &&
      githubAccounts.length === 0 &&
      gitlabConnections.length === 0 &&
      otherConnections.length === 0;
    const leadWithFolder = localFirst || (folderOk && noRemoteConnected);
    const rows: ImportSourceState[] = leadWithFolder
      ? [folderRow, ...remoteRows]
      : [...remoteRows, folderRow];

    for (const row of rows) if (!row.detail) row.detail = row.status;

    return {
      rows,
      byId: Object.fromEntries(rows.map((r) => [r.source, r])) as Record<
        ImportSource,
        ImportSourceState
      >,
      gitlabConnections,
      otherConnections,
      loading,
    };
  }, [gitConnections, installations, githubToken, folderOk, localFirst]);
}
