// GitLab REST write helpers (merge requests and issues), counterpart to `githubApi.ts`.
//
// GitLab accepts a batched commit via `POST /projects/:id/repository/commits`,
// but requires each file action to specify `create` vs `update` (400 on
// mismatch), so `resolveActions` probes each path first.
//
// Auth uses the user's OAuth token (`api` scope) or a fine-grained PAT with
// project permissions derived via `gitlabPermissionsFor` in `repoCredential.ts`.

import type { WriteEntry, PrRef, IssueRef } from './githubApi.js';
import { gitHostBaseUrl, gitHostOptions } from '../../../../backend/lib/ssrfGuard.js';
import { guardedFetch as guarded } from '../gitHostRequests/guardedFetch.js';

const guardedFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  guarded(url, init, { ssrf: gitHostOptions(process.env) });

export class GitlabApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
  ) {
    super(message);
    this.name = 'GitlabApiError';
  }
}

/** GitLab addresses a project by its URL-encoded path. `a/b/c` → `a%2Fb%2Fc`. */
export function projectId(repoPath: string): string {
  return encodeURIComponent(repoPath);
}

async function glFetch(
  method: 'GET' | 'POST' | 'PUT' | 'HEAD',
  url: string,
  accessToken: string,
  body?: unknown,
): Promise<unknown> {
  // The token goes only to an address the guard checked: over http, a private
  // one. See `gitHostRequests/guardedFetch.ts`.
  const res = await guardedFetch(url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'user-agent': 'statecraft-outbound-worker',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GitlabApiError(
      `GitLab ${res.status} ${res.statusText} on ${method} ${url}: ${text.slice(0, 400)}`,
      res.status,
      url,
    );
  }
  if (res.status === 204 || method === 'HEAD') return null;
  return res.json().catch(() => null);
}

export type GitlabWriteErrorCode =
  | 'forbidden_needs_write'
  | 'not_found'
  | 'unprocessable'
  | 'unknown';

/**
 * Map a write failure to an actionable error. A 401/403 indicates a revoked or
 * under-scoped grant; prefer GitLab's own error body when present because it
 * names the exact missing fine-grained permission.
 */
export function classifyGitlabWriteError(err: unknown): {
  code: GitlabWriteErrorCode;
  message: string;
} {
  if (err instanceof GitlabApiError) {
    if (err.status === 401 || err.status === 403) {
      const detail = gitlabMessageOf(err);
      return {
        code: 'forbidden_needs_write',
        message: detail
          ? `GitLab refused the write: ${detail} Re-mint the token with that permission, reconnect it under Account → Integrations, then retry.`
          : "Your GitLab connection doesn't have permission to write to this project. " +
            'Reconnect it under Account → Integrations with merge-request and issue permissions, then retry.',
      };
    }
    if (err.status === 404 || err.status === 410) {
      return { code: 'not_found', message: err.message };
    }
    if (err.status === 400 || err.status === 422) {
      return { code: 'unprocessable', message: err.message };
    }
  }
  return { code: 'unknown', message: err instanceof Error ? err.message : String(err) };
}

/**
 * Extract the human-readable `message` or `error` string from the JSON body
 * embedded in `GitlabApiError.message`, or null if truncated/non-string.
 */
function gitlabMessageOf(err: GitlabApiError): string | null {
  const start = err.message.indexOf('{');
  if (start < 0) return null;
  let body: unknown;
  try {
    body = JSON.parse(err.message.slice(start));
  } catch {
    // Truncated at 400 chars, so an over-long body won't parse. Expected.
    return null;
  }
  const raw = (body as { message?: unknown; error?: unknown } | null)?.message ??
    (body as { error?: unknown } | null)?.error;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  const text = raw.trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

async function branchExists(
  base: string,
  accessToken: string,
  branch: string,
): Promise<boolean> {
  try {
    await glFetch('GET', `${base}/repository/branches/${encodeURIComponent(branch)}`, accessToken);
    return true;
  } catch (err) {
    if (err instanceof GitlabApiError && err.status === 404) return false;
    throw err;
  }
}

async function fileExists(
  base: string,
  accessToken: string,
  path: string,
  ref: string,
): Promise<boolean> {
  try {
    await glFetch(
      'HEAD',
      `${base}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`,
      accessToken,
    );
    return true;
  } catch (err) {
    if (err instanceof GitlabApiError && err.status === 404) return false;
    throw err;
  }
}

interface CommitAction {
  action: 'create' | 'update' | 'delete';
  file_path: string;
  content?: string;
  encoding?: 'base64';
}

/**
 * Convert staged files into GitLab commit actions by probing each path
 * sequentially against `ref` (the commit's base branch) to choose `update` vs
 * `create` without bursting self-hosted instances.
 */
async function resolveActions(
  base: string,
  accessToken: string,
  files: WriteEntry[],
  // Always the branch this commit is based on (`workBranch` if it exists, else `baseBranch`).
  ref: string,
): Promise<CommitAction[]> {
  const actions: CommitAction[] = [];
  for (const f of files) {
    if (f.deleted) {
      actions.push({ action: 'delete', file_path: f.path });
      continue;
    }
    const exists = await fileExists(base, accessToken, f.path, ref);
    actions.push({
      action: exists ? 'update' : 'create',
      file_path: f.path,
      content: f.encoding === 'base64' ? f.content ?? '' : Buffer.from(f.content ?? '', 'utf8').toString('base64'),
      encoding: 'base64',
    });
  }
  return actions;
}

/**
 * Commit staged files onto `workBranch` and open (or reuse) a merge request.
 * When `workBranch` already exists, commits onto it without `start_branch` so
 * files from earlier refinement turns persist; the first commit passes
 * `start_branch: baseBranch`, which creates `workBranch` atomically.
 */
export async function commitAndOpenMergeRequest(args: {
  host: string;
  repoPath: string;
  baseBranch: string;
  workBranch: string;
  files: WriteEntry[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
  accessToken: string;
}): Promise<PrRef> {
  const { host, repoPath, baseBranch, workBranch, accessToken } = args;
  const base = `${gitHostBaseUrl(host)}/api/v4/projects/${projectId(repoPath)}`;

  const exists = await branchExists(base, accessToken, workBranch);
  // Probe against `baseBranch` on the first commit because `start_branch`
  // inherits its files and GitLab 400s if an existing path uses `create`.
  const actions = await resolveActions(
    base,
    accessToken,
    args.files,
    exists ? workBranch : baseBranch,
  );
  if (actions.length > 0) {
    await glFetch('POST', `${base}/repository/commits`, accessToken, {
      branch: workBranch,
      ...(exists ? {} : { start_branch: baseBranch }),
      commit_message: args.commitMessage,
      actions,
    });
  }

  // Reuse an open MR for this branch, else open one.
  const open = (await glFetch(
    'GET',
    `${base}/merge_requests?state=opened&source_branch=${encodeURIComponent(workBranch)}`,
    accessToken,
  )) as Array<{ iid: number; web_url: string }> | null;
  if (Array.isArray(open) && open.length > 0) {
    // Keep title/body current with the latest run — best-effort, as on GitHub.
    await glFetch('PUT', `${base}/merge_requests/${open[0].iid}`, accessToken, {
      title: args.prTitle,
      description: args.prBody,
    }).catch(() => {});
    return { number: open[0].iid, url: open[0].web_url, branch: workBranch };
  }
  const mr = (await glFetch('POST', `${base}/merge_requests`, accessToken, {
    source_branch: workBranch,
    target_branch: baseBranch,
    title: args.prTitle,
    description: args.prBody,
    // Statecraft's branch is disposable once merged, and leaving it behind
    // clutters a project the user didn't ask us to tidy.
    remove_source_branch: true,
  })) as { iid: number; web_url: string };
  return { number: mr.iid, url: mr.web_url, branch: workBranch };
}

// -- Issues -------------------------------------------------------------------

export async function createGitlabIssue(args: {
  host: string;
  repoPath: string;
  title: string;
  body: string;
  accessToken: string;
}): Promise<IssueRef> {
  const base = `${gitHostBaseUrl(args.host)}/api/v4/projects/${projectId(args.repoPath)}`;
  const res = (await glFetch('POST', `${base}/issues`, args.accessToken, {
    title: args.title,
    description: args.body,
  })) as { iid: number; web_url: string };
  return { number: res.iid, url: res.web_url };
}

export async function updateGitlabIssue(args: {
  host: string;
  repoPath: string;
  issueNumber: number;
  title: string;
  body: string;
  accessToken: string;
}): Promise<IssueRef> {
  const base = `${gitHostBaseUrl(args.host)}/api/v4/projects/${projectId(args.repoPath)}`;
  const res = (await glFetch('PUT', `${base}/issues/${args.issueNumber}`, args.accessToken, {
    title: args.title,
    description: args.body,
  })) as { iid: number; web_url: string };
  return { number: res.iid, url: res.web_url };
}
