// GitLab REST WRITE helpers — the merge-request and issue counterparts to
// `githubApi.ts` (issue #207 Phase 2).
//
// GitLab's commit model is simpler than GitHub's. GitHub needs blob, tree,
// commit, ref — four round-trips plus one per file — because it exposes the git
// object database directly. GitLab takes the whole change in one call:
//
//   POST /projects/:id/repository/commits
//   { branch, start_branch?, commit_message, actions: [{action, file_path, …}] }
//
// The cost is that GitLab wants to know, per file, whether it is a `create` or
// an `update`: it 400s on creating an existing path or updating a missing one.
// GitHub's tree API does not care. So this module probes each written path
// first; see `resolveActions`.
//
// Auth is the user's stored credential (OAuth access token or PAT). What that
// has to grant depends on which: an OAuth connection needs `api`, because
// GitLab shipped no fine-grained OAuth scopes and `api` is the narrowest grant
// that can open a merge request. A **fine-grained personal access token** (GA
// in GitLab 19.2) can instead carry exactly the permissions the calls below
// use, on one project: `create_commit`, `read_branch`, `read_repository`,
// `read`/`create`/`update_merge_request`, `create`/`update_work_item`. That list
// is derived rather than restated; see `gitlabPermissionsFor` in
// `convex/lib/repoCredential.ts`, which the resolver gates on, and
// `.claude/docs/git-hosts.md`.

import type { WriteEntry, PrRef, IssueRef } from './githubApi.js';
import { gitHostBaseUrl, gitHostOptions } from '../../../../convex/lib/ssrfGuard.js';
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
 * Map a write failure to something actionable.
 *
 * A 401/403 here means the credential can't write: an OAuth connection holding
 * only `read_api`, or a fine-grained token missing the permission this call
 * needed. Both are meant to be caught up front by `resolveRepoCredential`'s
 * gate, so reaching this point means the grant changed on GitLab's side, the
 * token was revoked, or we couldn't introspect it at connect time.
 *
 * **GitLab's own body is the better message when it has one.** Under
 * fine-grained enforcement it reads e.g. "Access denied: This operation requires
 * a fine-grained personal access token with the following project permissions:
 * [Merge Request: Create]" — it names the permission, in the exact wording of
 * the page the user has to go and tick it on. Anything we compose is a guess by
 * comparison, so we quote it and add the fix.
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
 * The human sentence out of a GitLab error body, if there is one.
 *
 * GitLab answers with `{"message": …}` on most endpoints and `{"error": …}` on
 * a few, and `message` is sometimes an object keyed by field rather than a
 * string. `GitlabApiError.message` embeds the raw (truncated) body, so parse it
 * back out rather than threading a second field through every throw site.
 *
 * Returns null on anything unrecognised: a half-parsed body shown to a user is
 * less useful than the generic sentence it would displace.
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
 * Turn the staged file set into GitLab commit actions.
 *
 * The per-file existence probe is the price of GitLab's batched commit. It runs
 * against `ref`, the branch the commit will be based on, which on the first
 * commit is the base branch rather than the not-yet-created work branch. So both
 * a file created on an earlier refinement turn and a file that has been on
 * `main` all along are correctly seen as an `update`.
 *
 * Probes run sequentially. An export turn writes a handful of files, and a few
 * hundred milliseconds costs less than a burst of parallel requests against a
 * self-hosted instance.
 */
async function resolveActions(
  base: string,
  accessToken: string,
  files: WriteEntry[],
  // Deliberately non-nullable. It was `string | null`, and the null case ("no
  // work branch yet") skipped the probe for the commit that most needs it. There
  // is always a ref to probe, because there is always a branch this commit is
  // based on.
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
 * Commit this turn's staged files onto `workBranch` and open a merge request if
 * one isn't already open for it.
 *
 * Preserves the incremental-refinement semantics issue #211 fixed for GitHub:
 * when the work branch already exists we commit ONTO it (`branch` only, no
 * `start_branch`), so files written on earlier turns that this turn doesn't
 * touch persist. Only the first commit bases off `baseBranch`, via
 * `start_branch`. GitLab creates the branch as a side effect of that first
 * commit, so there is no separate ref-creation call.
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
  // Probe against whatever this commit will be BASED on, which is not always
  // the work branch. On the first commit the work branch doesn't exist yet and
  // `start_branch: baseBranch` creates it — inheriting every file already on
  // the base. Probing `null` there (the previous behaviour, on the reasoning
  // that "no branch yet ⇒ nothing can exist") marked all of them `create`, and
  // GitLab 400s on creating a path that already exists. The effect was that
  // any export touching an existing file failed on its first commit, so only a
  // pure-new-file export could ever have succeeded.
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
