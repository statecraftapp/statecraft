// The write side of the provider split (issue #207 Phase 2).
//
// Reads went provider-blind in Phase 1: the worker takes a host, a path and an
// opaque credential and clones. Writes can't, because a pull request and a merge
// request are genuinely different APIs — so instead of pretending, this is the
// one seam where the worker still knows which host it's talking to, and
// everything downstream of it doesn't.
//
// `null` is a first-class value here. A folder-served run (issue #244) has no
// repo identity and no credential, which is exactly why it can't open a pull
// request; the tool factories withhold `open_pr` rather than being handed an
// object that throws. Same for a read-scoped GitLab connection, which is
// refused earlier still, at run create.

import {
  commitAndOpenPr,
  createIssue,
  updateIssue,
  classifyGithubWriteError,
  type GithubCredentialKind,
  type GitWriteOperation,
  type WriteEntry,
  type PrRef,
  type IssueRef,
} from './githubApi.js';
import {
  commitAndOpenMergeRequest,
  createGitlabIssue,
  updateGitlabIssue,
  classifyGitlabWriteError,
} from './gitlabApi.js';
import type { CredentialScope, RepoRef } from '../../../../backend/lib/repoCredential.js';

export interface GitWriteApi {
  /** 'pull request' / 'merge request'. Threaded into agent-facing copy. */
  readonly changeRequestLabel: string;
  /** 'GitHub' / the host. For user-facing messages. */
  readonly hostLabel: string;
  openChangeRequest(args: {
    baseBranch: string;
    workBranch: string;
    files: WriteEntry[];
    commitMessage: string;
    title: string;
    body: string;
  }): Promise<PrRef>;
  createOrUpdateIssue(args: {
    issueNumber?: number;
    title: string;
    body: string;
  }): Promise<IssueRef>;
  classifyError(err: unknown, op: GitWriteOperation): { code: string; message: string };
}

function makeGithubWriteApi(
  owner: string,
  repo: string,
  accessToken: string,
  credential: GithubCredentialKind,
): GitWriteApi {
  return {
    changeRequestLabel: 'pull request',
    hostLabel: 'GitHub',
    openChangeRequest: (a) =>
      commitAndOpenPr({
        owner,
        repo,
        baseBranch: a.baseBranch,
        workBranch: a.workBranch,
        files: a.files,
        commitMessage: a.commitMessage,
        prTitle: a.title,
        prBody: a.body,
        accessToken,
      }),
    createOrUpdateIssue: (a) =>
      a.issueNumber === undefined
        ? createIssue({ owner, repo, title: a.title, body: a.body, accessToken })
        : updateIssue({
            owner,
            repo,
            issueNumber: a.issueNumber,
            title: a.title,
            body: a.body,
            accessToken,
          }),
    classifyError: (err, op) => classifyGithubWriteError(err, credential, op),
  };
}

function makeGitlabWriteApi(host: string, repoPath: string, accessToken: string): GitWriteApi {
  return {
    changeRequestLabel: 'merge request',
    hostLabel: host,
    openChangeRequest: (a) =>
      commitAndOpenMergeRequest({
        host,
        repoPath,
        baseBranch: a.baseBranch,
        workBranch: a.workBranch,
        files: a.files,
        commitMessage: a.commitMessage,
        prTitle: a.title,
        prBody: a.body,
        accessToken,
      }),
    createOrUpdateIssue: (a) =>
      a.issueNumber === undefined
        ? createGitlabIssue({ host, repoPath, title: a.title, body: a.body, accessToken })
        : updateGitlabIssue({
            host,
            repoPath,
            issueNumber: a.issueNumber,
            title: a.title,
            body: a.body,
            accessToken,
          }),
    classifyError: (err) => classifyGitlabWriteError(err),
  };
}

/**
 * Build the write API for a run, or null when this run cannot write at all.
 *
 * Null for: a folder-served run, a run with no credential, and a `generic` git
 * host — the last one deliberately. We can CLONE from any host over plain git,
 * but opening a change request needs that host's REST API, and there is no
 * generic one. A Gitea or Bitbucket user gets import and plans today; a merge
 * request there would need its own implementation, not a guess.
 *
 * `credentialScope` is the resolved credential's `scope`. On GitHub it says
 * whether the token is an App installation's or the user's own, which decides
 * what a permission error tells them to fix.
 */
export function makeGitWriteApi(
  ref: RepoRef | null,
  accessToken: string | null,
  credentialScope?: CredentialScope,
): GitWriteApi | null {
  if (!ref || !accessToken) return null;
  if (ref.kind === 'github') {
    const spec = ref.repo?.split('/') ?? [];
    if (spec.length !== 2) return null;
    return makeGithubWriteApi(
      spec[0],
      spec[1],
      accessToken,
      credentialScope === 'connection' ? 'token' : 'app',
    );
  }
  if (ref.kind === 'git' && ref.gitProvider === 'gitlab' && ref.host && ref.repoPath) {
    return makeGitlabWriteApi(ref.host, ref.repoPath, accessToken);
  }
  return null;
}

export type { WriteEntry, PrRef, IssueRef, GitWriteOperation };
