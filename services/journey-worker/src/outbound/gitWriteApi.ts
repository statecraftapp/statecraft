// Provider-specific write adapter (GitHub PRs/issues vs GitLab MRs/issues).
// Downstream callers stay host-blind. `null` is a first-class result when a run
// cannot write (folder-served runs, missing credentials, or unsupported hosts),
// allowing tool factories to withhold `open_pr` structurally.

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
 * Build the write API for a run, or `null` when it cannot write (folder-served
 * runs, missing credential, or generic git hosts without a REST write adapter).
 * `credentialScope` distinguishes GitHub App vs personal token for error hints.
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
