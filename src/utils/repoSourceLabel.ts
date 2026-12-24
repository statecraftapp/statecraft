// How a run's source repo is named in the UI (issue #207).
//
// Run pages must not read `repoSource.repo` directly. That field is only
// populated on the github arm, so a folder-served run rendered the literal
// string `<github>` at the user (JourneyImportRoute) and a run on any other
// host rendered nothing at all.
//
// Reuses the shared `hostOfRepoRef` / `pathOfRepoRef` so the label can't
// disagree with what was actually cloned.

import { hostOfRepoRef, pathOfRepoRef, type RepoRef } from '../../backend/lib/repoCredential';
import { gitHostBaseUrl } from '../../backend/lib/ssrfGuard';

export interface DisplayRepoSource {
  kind: 'github' | 'git' | 'folder' | 'local';
  repo?: string;
  host?: string;
  repoPath?: string;
  path?: string;
  label?: string;
}

/**
 * A short human label for a run's source.
 *
 * GitHub stays bare `owner/name`. It is the overwhelmingly common case, and
 * prefixing every one of them with `github.com/` would be noise. Any other host
 * is qualified, because there the host carries information.
 */
export function repoSourceLabel(source: DisplayRepoSource | null | undefined): string {
  if (!source) return 'a repository';
  if (source.kind === 'folder') return source.label ?? 'a local folder';
  if (source.kind === 'local') return source.path ?? source.label ?? 'a local path';
  const ref: RepoRef = {
    kind: source.kind,
    repo: source.repo ?? null,
    host: source.host ?? null,
    repoPath: source.repoPath ?? null,
  };
  const path = pathOfRepoRef(ref);
  if (!path) return 'a repository';
  const host = hostOfRepoRef(ref);
  return host && host !== 'github.com' ? `${host}/${path}` : path;
}

/** The host a run's source lives on, for copy that names it ("merge on X"). */
export function repoSourceHostLabel(source: DisplayRepoSource | null | undefined): string {
  if (!source || source.kind === 'folder' || source.kind === 'local') return 'your machine';
  const host = hostOfRepoRef({ kind: source.kind, host: source.host ?? null });
  if (!host) return 'the host';
  return host === 'github.com' ? 'GitHub' : host;
}

/** What a change request is called on a host: PR on GitHub, MR on GitLab. */
export interface PrContextLike {
  repo: string;
  prNumber: number;
  provider?: 'github' | 'gitlab';
  host?: string;
}

/**
 * A link to the pull/merge request a PR-review project came from.
 *
 * Do not build `https://github.com/${repo}/pull/${n}` by hand, as the editor's
 * badge once did. It is wrong for a review that came from anywhere else
 * (issue #207 Phase 3).
 */
export function prContextLink(pr: PrContextLike): {
  url: string;
  label: string;
  title: string;
} {
  if ((pr.provider ?? 'github') === 'gitlab') {
    const host = pr.host ?? 'gitlab.com';
    return {
      url: `${gitHostBaseUrl(host)}/${pr.repo}/-/merge_requests/${pr.prNumber}`,
      label: `MR !${pr.prNumber}`,
      title: `Opens ${pr.repo} merge request !${pr.prNumber} on ${host}`,
    };
  }
  return {
    url: `https://github.com/${pr.repo}/pull/${pr.prNumber}`,
    label: `PR #${pr.prNumber}`,
    title: `Opens ${pr.repo} PR #${pr.prNumber} on GitHub`,
  };
}
