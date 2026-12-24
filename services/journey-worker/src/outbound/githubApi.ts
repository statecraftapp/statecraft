// GitHub REST write helpers for the outbound families. The existing
// prReview/githubApi.ts `ghFetch` is GET-only; this adds a method/body-capable
// primitive plus the two write paths:
//   - issue create / update            (issue #208 proposal)
//   - blob → tree → commit → ref → PR  (issue #186 export)
//
// The commit is built entirely from an in-memory file set via the Git Data
// API — never `git push` — so no code path can touch anything but the work
// branch. Auth is a GitHub App installation token or the user's personal
// access token; either way the write needs Issues: Write for proposals and
// Contents + Pull requests: Write for exports. A write without it 403s and is
// classified `forbidden_needs_write`, with a hint for that credential.

import { githubApiUrl } from '../../../../backend/lib/providerUrls.js';
import { gitHostOptions } from '../../../../backend/lib/ssrfGuard.js';
import { guardedFetch as guarded } from '../gitHostRequests/guardedFetch.js';

// `GITHUB_API_URL`, so GitHub Enterprise Server works.
const BASE = githubApiUrl();

const guardedFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  guarded(url, init, { ssrf: gitHostOptions(process.env) });

export class GithubApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
  ) {
    super(message);
    this.name = 'GithubApiError';
  }
}

async function ghFetch(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  accessToken: string,
  body?: unknown,
): Promise<unknown> {
  // Route through `guardedFetch` so self-hosted `GITHUB_API_URL` endpoints get
  // the same DNS pinning, redirect refusal and plain-HTTP guards as GitLab.
  const res = await guardedFetch(url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'statecraft-outbound-worker',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GithubApiError(
      `GitHub ${res.status} ${res.statusText} on ${method} ${url}: ${text.slice(0, 400)}`,
      res.status,
      url,
    );
  }
  if (res.status === 204) return null;
  return res.json().catch(() => null);
}

// Map a write failure to a self-correctable / actionable code. A 401/403 on a
// write means the credential lacks the permission (Issues / Contents / Pull
// requests: Write), so the run fails with a hint, not a generic error. The fix
// depends on the credential: an App installation is re-approved on GitHub, a
// personal access token is edited or replaced (`credential`).
export type GithubWriteErrorCode =
  | 'forbidden_needs_write'
  | 'not_found'
  | 'unprocessable'
  | 'unknown';

/** Which GitHub credential a run is writing with. */
export type GithubCredentialKind = 'app' | 'token';

/** What the write was for. Picks the permissions the hint names. */
export type GitWriteOperation = 'change_request' | 'issue';

const TOKEN_PERMISSIONS: Record<GitWriteOperation, { action: string; permissions: string }> = {
  change_request: { action: 'open pull requests', permissions: 'Contents and Pull requests' },
  issue: { action: 'open issues', permissions: 'Issues' },
};

export function classifyGithubWriteError(
  err: unknown,
  credential: GithubCredentialKind = 'app',
  op: GitWriteOperation = 'change_request',
): {
  code: GithubWriteErrorCode;
  message: string;
} {
  if (err instanceof GithubApiError) {
    if (err.status === 401 && credential === 'token') {
      return {
        code: 'forbidden_needs_write',
        message:
          'GitHub did not accept your token. It may have expired or been revoked. ' +
          'Add a new token under Account → Integrations → GitHub access, then retry.',
      };
    }
    if (err.status === 403 || err.status === 401) {
      if (credential === 'token') {
        const need = TOKEN_PERMISSIONS[op];
        return {
          code: 'forbidden_needs_write',
          message:
            `Your GitHub token cannot ${need.action} on this repository. ` +
            `A fine-grained token needs read and write access to ${need.permissions}. ` +
            'Edit the token on GitHub to add this access, or replace the token under Account → Integrations → GitHub access. Then retry.',
        };
      }
      return {
        code: 'forbidden_needs_write',
        message:
          'The Statecraft GitHub App cannot write to this repository yet. ' +
          'Open Account → Integrations → GitHub access, select Manage on GitHub and approve the updated permissions. Then retry.',
      };
    }
    if (err.status === 404 || err.status === 410) {
      return { code: 'not_found', message: err.message };
    }
    if (err.status === 422) {
      return { code: 'unprocessable', message: err.message };
    }
  }
  return { code: 'unknown', message: err instanceof Error ? err.message : String(err) };
}

const COMMITTER = {
  name: 'statecraft[bot]',
  email: 'statecraft[bot]@users.noreply.github.com',
};

// -- Issues (proposal, #208) --------------------------------------------------

export interface IssueRef {
  number: number;
  url: string;
}

export async function createIssue(args: {
  owner: string;
  repo: string;
  title: string;
  body: string;
  accessToken: string;
}): Promise<IssueRef> {
  const res = (await ghFetch('POST', `${BASE}/repos/${args.owner}/${args.repo}/issues`, args.accessToken, {
    title: args.title,
    body: args.body,
  })) as { number: number; html_url: string };
  return { number: res.number, url: res.html_url };
}

export async function updateIssue(args: {
  owner: string;
  repo: string;
  issueNumber: number;
  title: string;
  body: string;
  accessToken: string;
}): Promise<IssueRef> {
  const res = (await ghFetch(
    'PATCH',
    `${BASE}/repos/${args.owner}/${args.repo}/issues/${args.issueNumber}`,
    args.accessToken,
    { title: args.title, body: args.body },
  )) as { number: number; html_url: string };
  return { number: res.number, url: res.html_url };
}

// -- Pull request via the Git Data API (export, #186) -------------------------

export interface WriteEntry {
  path: string;
  // Present for create/update; absent means "delete this path".
  content?: string;
  // 'base64' when `content` is already base64, as for a copied image.
  // Absent means UTF-8 text.
  encoding?: 'base64';
  deleted?: boolean;
}

export interface PrRef {
  number: number;
  url: string;
  branch: string;
}

// Build one commit from this turn's staged file set and point `workBranch` at
// it, then open a PR if one isn't already open for the branch.
//
// Refinement is incremental over the accumulated work branch (issue #211):
// the commit is built on top of the work branch's *current* tree (its head is
// the parent), not re-derived from the base branch. So files created on
// earlier turns that this turn doesn't touch persist: `base_tree` carries
// them forward, and this turn's entries (including `sha:null` deletes and
// moves) overlay them. Only the very first commit, when the work branch
// doesn't exist yet, bases off `baseBranch`. The ref update is then a plain
// fast-forward (the new commit's parent is the current work-branch head), so
// a diverged branch 422s instead of being force-clobbered.
export async function commitAndOpenPr(args: {
  owner: string;
  repo: string;
  baseBranch: string;
  workBranch: string;
  files: WriteEntry[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
  accessToken: string;
}): Promise<PrRef> {
  const { owner, repo, baseBranch, workBranch, accessToken } = args;
  const repoBase = `${BASE}/repos/${owner}/${repo}`;

  // 1. Resolve the parent commit and its tree. Prefer the work branch
  //    (refinement: carries prior-turn files); fall back to the base branch
  //    only for the first commit, when the work branch doesn't exist yet.
  let workBranchExists = true;
  let parentCommitSha: string;
  try {
    const workRef = (await ghFetch(
      'GET',
      `${repoBase}/git/ref/heads/${encodeURIComponent(workBranch)}`,
      accessToken,
    )) as { object: { sha: string } };
    parentCommitSha = workRef.object.sha;
  } catch (err) {
    if (err instanceof GithubApiError && err.status === 404) {
      workBranchExists = false;
      const baseRef = (await ghFetch(
        'GET',
        `${repoBase}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
        accessToken,
      )) as { object: { sha: string } };
      parentCommitSha = baseRef.object.sha;
    } else {
      throw err;
    }
  }
  const parentCommit = (await ghFetch('GET', `${repoBase}/git/commits/${parentCommitSha}`, accessToken)) as {
    tree: { sha: string };
  };
  const baseTreeSha = parentCommit.tree.sha;

  // 2. Blob each written file (base64 to be unicode-safe); nulls for deletes.
  const treeEntries: Array<{
    path: string;
    mode: '100644';
    type: 'blob';
    sha: string | null;
  }> = [];
  for (const f of args.files) {
    if (f.deleted) {
      treeEntries.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
      continue;
    }
    const blob = (await ghFetch('POST', `${repoBase}/git/blobs`, accessToken, {
      content: f.encoding === 'base64' ? f.content ?? '' : Buffer.from(f.content ?? '', 'utf8').toString('base64'),
      encoding: 'base64',
    })) as { sha: string };
    treeEntries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  // 3. New tree on top of the parent tree, then a commit parented on it.
  const tree = (await ghFetch('POST', `${repoBase}/git/trees`, accessToken, {
    base_tree: baseTreeSha,
    tree: treeEntries,
  })) as { sha: string };
  const commit = (await ghFetch('POST', `${repoBase}/git/commits`, accessToken, {
    message: args.commitMessage,
    tree: tree.sha,
    parents: [parentCommitSha],
    author: COMMITTER,
    committer: COMMITTER,
  })) as { sha: string };

  // 4. Point the work branch at the new commit. Create the ref on first push;
  //    otherwise fast-forward it (force:false; the new commit descends from the
  //    current head, so this only fails if the branch diverged out-of-band, which
  //    we'd rather surface than clobber). Never touch the base branch.
  const workRefPath = `${repoBase}/git/refs/heads/${encodeURIComponent(workBranch)}`;
  if (workBranchExists) {
    try {
      await ghFetch('PATCH', workRefPath, accessToken, { sha: commit.sha, force: false });
    } catch (err) {
      if (err instanceof GithubApiError && err.status === 422) {
        throw new GithubApiError(
          `The export work branch "${workBranch}" has diverged (it was pushed to outside Statecraft), so this refinement can't fast-forward it without discarding those commits. Reconcile the branch on GitHub, or start a fresh export.`,
          422,
          workRefPath,
        );
      }
      throw err;
    }
  } else {
    await ghFetch('POST', `${repoBase}/git/refs`, accessToken, {
      ref: `refs/heads/${workBranch}`,
      sha: commit.sha,
    });
  }

  // 5. Reuse an existing open PR for this branch, else open one.
  const existing = (await ghFetch(
    'GET',
    `${repoBase}/pulls?head=${encodeURIComponent(`${owner}:${workBranch}`)}&state=open`,
    accessToken,
  )) as Array<{ number: number; html_url: string }>;
  if (Array.isArray(existing) && existing.length > 0) {
    // Keep the PR title/body current with the latest run.
    await ghFetch('PATCH', `${repoBase}/pulls/${existing[0].number}`, accessToken, {
      title: args.prTitle,
      body: args.prBody,
    }).catch(() => {
      /* title/body refresh is best-effort */
    });
    return { number: existing[0].number, url: existing[0].html_url, branch: workBranch };
  }
  const pr = (await ghFetch('POST', `${repoBase}/pulls`, accessToken, {
    title: args.prTitle,
    body: args.prBody,
    head: workBranch,
    base: baseBranch,
  })) as { number: number; html_url: string };
  return { number: pr.number, url: pr.html_url, branch: workBranch };
}
