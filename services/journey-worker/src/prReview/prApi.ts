// Lightweight GitHub REST helpers used by the PR-review worker. We hit just
// two endpoints: PR metadata (title + description) and the unified diff
// (combined patch across all changed files). Auth is the user's encrypted
// OAuth token, already decrypted by the worker via
// `prReviewRuns.getGithubTokenForRun`.
//
// The diff comes back as a single text blob in `application/vnd.github.v3.diff`
// format; the agent's `read_diff` tool slices it by path.

import { log } from '../log.js';
import { githubApiUrl } from '../../../../backend/lib/providerUrls.js';
import { gitHostBaseUrl, gitHostOptions } from '../../../../backend/lib/ssrfGuard.js';
import { guardedFetch, type GuardOptions } from '../gitHostRequests/guardedFetch.js';

export interface PrMetadata {
  number: number;
  title: string;
  body: string;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  changedFiles: number;
  // True when the host reports `changedFiles` as a floor (`"<n>+"` from GitLab
  // when its stored diff overflows on size; always false on GitHub). `raw_diffs`
  // recomputes from git and may still be complete, so a floor means completeness
  // cannot be confirmed rather than confirmed truncation.
  changedFilesApproximate: boolean;
  author: string;
}

export class PrApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
  ) {
    super(message);
    this.name = 'PrApiError';
  }
}

// `GITHUB_API_URL`, so GitHub Enterprise Server works.
const BASE = githubApiUrl();

// Hard cap on the PR diff blob the survey agent will consider. A vendored-
// dependency bump or a generated-file refactor can easily push the unified
// diff past tens of megabytes; we'd OOM the worker, or just burn money
// stuffing it into Anthropic context. 5 MB is well above any normal
// hand-written PR and is the same order of magnitude GitHub itself uses
// for its own diff-truncation defaults.
const MAX_PR_DIFF_BYTES = 5 * 1024 * 1024;

async function ghFetch(
  url: string,
  accessToken: string,
  accept: string,
  guard: GuardOptions = { ssrf: gitHostOptions(process.env) },
): Promise<Response> {
  const res = await guardedFetch(url, {
    headers: {
      'authorization': `Bearer ${accessToken}`,
      'accept': accept,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'statecraft-pr-review-worker',
    },
  }, guard);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new PrApiError(
      `GitHub ${res.status} ${res.statusText} on ${url}: ${body.slice(0, 400)}`,
      res.status,
      url,
    );
  }
  return res;
}

async function fetchGithubPrMetadata(args: {
  owner: string;
  repo: string;
  prNumber: number;
  accessToken: string;
  guard?: GuardOptions;
}): Promise<PrMetadata> {
  const url = `${BASE}/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`;
  const res = await ghFetch(url, args.accessToken, 'application/vnd.github+json', args.guard);
  const json = (await res.json()) as {
    number: number;
    title: string;
    body: string | null;
    base: { ref: string; sha: string };
    head: { ref: string; sha: string };
    changed_files: number;
    user: { login: string };
  };
  return {
    number: json.number,
    title: json.title,
    body: json.body ?? '',
    baseRef: json.base.ref,
    baseSha: json.base.sha,
    headRef: json.head.ref,
    headSha: json.head.sha,
    changedFiles: json.changed_files,
    changedFilesApproximate: false,
    author: json.user.login,
  };
}

// Unified diff for the PR, the format `git show` produces. One concatenated
// blob across all changed files; the agent's `read_diff` tool parses it.
//
// Diffs larger than `MAX_PR_DIFF_BYTES` are rejected up front (the response
// is a single text blob, so we can't usefully truncate without breaking the
// hunk parser anyway). The error surfaces as `github_api_413` in the
// worker's `fail()` taxonomy, which the PR comment renders cleanly.
async function fetchGithubPrDiff(args: {
  owner: string;
  repo: string;
  prNumber: number;
  accessToken: string;
  guard?: GuardOptions;
}): Promise<string> {
  const url = `${BASE}/repos/${args.owner}/${args.repo}/pulls/${args.prNumber}`;
  const res = await ghFetch(url, args.accessToken, 'application/vnd.github.v3.diff', args.guard);

  // Cheap pre-check: GitHub returns content-length on diff responses.
  // Also defends against a missing or lying header, since we re-check
  // post-read below.
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declaredLen = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_PR_DIFF_BYTES) {
      throw new PrApiError(
        `PR diff is ${declaredLen} bytes (cap ${MAX_PR_DIFF_BYTES}). Refusing to load — PR is likely a vendored dependency bump or a generated-file rewrite.`,
        413,
        url,
      );
    }
  }
  const text = await res.text();
  if (text.length > MAX_PR_DIFF_BYTES) {
    throw new PrApiError(
      `PR diff is ${text.length} bytes (cap ${MAX_PR_DIFF_BYTES}). Refusing to load — PR is likely a vendored dependency bump or a generated-file rewrite.`,
      413,
      url,
    );
  }
  log.info('fetched pr diff', {
    owner: args.owner,
    repo: args.repo,
    prNumber: args.prNumber,
    bytes: text.length,
  });
  return text;
}

// Parse the unified diff into per-file entries. Lets `read_diff` return only
// the hunks for the path(s) the agent asks about, instead of dumping the
// whole blob into context every call.
// -- GitLab ------------------------------------------------------------------

/**
 * MR metadata. Maps GitLab's shape onto `PrMetadata`, filling the four fields
 * the worker actually reads and leaving the ref/sha fields as the empty
 * strings nothing consumes. They are spelled out rather than faked with
 * plausible values, because a plausible-looking wrong sha is more misleading
 * than an obviously unused one.
 */
async function fetchGitlabMrMetadata(args: {
  host: string;
  repoPath: string;
  prNumber: number;
  accessToken: string;
  guard?: GuardOptions;
}): Promise<PrMetadata> {
  const url = `${gitHostBaseUrl(args.host)}/api/v4/projects/${encodeURIComponent(args.repoPath)}/merge_requests/${args.prNumber}`;
  const res = await glFetch(url, args.accessToken, args.guard);
  const json = (await res.json()) as {
    iid: number;
    title: string;
    description: string | null;
    author?: { username?: string };
    changes_count?: string;
  };
  return {
    number: json.iid,
    title: json.title,
    body: json.description ?? '',
    baseRef: '',
    baseSha: '',
    headRef: '',
    headSha: '',
    // GitLab reports this as a string, and appends "+" once the MR passes its
    // diff limits, at which point the number is a floor, not a count. That
    // suffix is the only up-front warning we get that `raw_diffs` will hand
    // back a partial blob, so don't parse it away silently.
    changedFiles: Number.parseInt(json.changes_count ?? '0', 10) || 0,
    changedFilesApproximate: (json.changes_count ?? '').trim().endsWith('+'),
    author: json.author?.username ?? 'unknown',
  };
}

/**
 * The MR diff as a unified blob.
 *
 * Uses `/raw_diffs`, not `/changes`, which returns per-file JSON whose `diff`
 * strings carry no `diff --git` header and would parse to zero files. Same
 * MAX_PR_DIFF_BYTES cap as the GitHub path, for the same reason.
 */
async function fetchGitlabMrDiff(args: {
  host: string;
  repoPath: string;
  prNumber: number;
  accessToken: string;
  guard?: GuardOptions;
}): Promise<string> {
  const url = `${gitHostBaseUrl(args.host)}/api/v4/projects/${encodeURIComponent(args.repoPath)}/merge_requests/${args.prNumber}/raw_diffs`;
  const res = await glFetch(url, args.accessToken, args.guard);
  const declared = res.headers.get('content-length');
  if (declared !== null) {
    const len = Number.parseInt(declared, 10);
    if (Number.isFinite(len) && len > MAX_PR_DIFF_BYTES) {
      throw new PrApiError(
        `Merge-request diff is ${len} bytes, over the ${MAX_PR_DIFF_BYTES}-byte cap.`,
        413,
        url,
      );
    }
  }
  const text = await res.text();
  if (text.length > MAX_PR_DIFF_BYTES) {
    throw new PrApiError(
      `Merge-request diff is ${text.length} bytes, over the ${MAX_PR_DIFF_BYTES}-byte cap.`,
      413,
      url,
    );
  }
  return text;
}

/**
 * A GitLab API request. The GitLab host is the one the user connected, so
 * the request goes through `guardedFetch`: it checks every address the host
 * resolves to, refuses metadata addresses and public addresses over http,
 * and connects only to the address it checked.
 */
async function glFetch(
  url: string,
  accessToken: string,
  guard: GuardOptions = { ssrf: gitHostOptions(process.env) },
): Promise<Response> {
  const res = await guardedFetch(url, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      'user-agent': 'statecraft-pr-review-worker',
    },
  }, guard);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new PrApiError(
      `GitLab ${res.status} ${res.statusText} on ${url}: ${body.slice(0, 400)}`,
      res.status,
      url,
    );
  }
  return res;
}

// -- Dispatch ----------------------------------------------------------------

/** Where a PR-review run reads its change from. */
export interface PrSource {
  provider: 'github' | 'gitlab';
  host: string;
  /** `owner/name` on GitHub; a possibly-nested project path on GitLab. */
  repoPath: string;
  prNumber: number;
  accessToken: string;
}

/** `guard` replaces the address checks' options in tests. */
export function fetchPrMetadata(src: PrSource, guard?: GuardOptions): Promise<PrMetadata> {
  if (src.provider === 'gitlab') return fetchGitlabMrMetadata({ ...src, guard });
  const [owner, repo] = src.repoPath.split('/');
  return fetchGithubPrMetadata({ owner, repo, prNumber: src.prNumber, accessToken: src.accessToken, guard });
}

/** `guard` replaces the address checks' options in tests. */
export function fetchPrDiff(src: PrSource, guard?: GuardOptions): Promise<string> {
  if (src.provider === 'gitlab') return fetchGitlabMrDiff({ ...src, guard });
  const [owner, repo] = src.repoPath.split('/');
  return fetchGithubPrDiff({ owner, repo, prNumber: src.prNumber, accessToken: src.accessToken, guard });
}

export interface ParsedDiffFile {
  path: string;
  // `oldPath` is set when a rename happened (`diff --git a/old b/new`); the
  // agent can use this to follow a moved file.
  oldPath: string | null;
  // The raw chunk of diff text for this file (including the `diff --git`
  // header line). Returning the raw chunk lets the agent see context, hunk
  // headers (`@@ -1,5 +1,7 @@`), and additions/removals side by side.
  rawChunk: string;
  // Number of added / removed lines (`+` and `-` not counting the headers).
  added: number;
  removed: number;
}

export interface DiffCoverage {
  /** Files we actually parsed out of the diff blob. */
  parsedFiles: number;
  /** Files the host says the change contains (a floor, if `approximate`). */
  reportedFiles: number;
  /** True when we can prove we're looking at less than the whole change. */
  partial: boolean;
  /** Human-readable, safe to put in a prompt or a run turn. Null when whole. */
  reason: string | null;
}

/**
 * Compare parsed diff files against host-reported counts to detect silent
 * server-side truncation (e.g. GitLab `raw_diffs` returning HTTP 200 with a
 * partial diff, unlike our own `MAX_PR_DIFF_BYTES` cap which fails with 413).
 *
 * Flags partial if `changedFilesApproximate` is set (checked first: overshooting
 * a `"<n>+"` floor cannot prove completeness) or if `parsedFiles < reportedFiles`.
 * Overshooting an exact count is not partial (e.g. GitHub counts renames once).
 */
export function assessDiffCoverage(
  parsed: ParsedDiffFile[],
  metadata: Pick<PrMetadata, 'changedFiles' | 'changedFilesApproximate'>,
): DiffCoverage {
  const parsedFiles = parsed.length;
  const reportedFiles = metadata.changedFiles;
  // A reported count of 0 means the host didn't tell us (GitLab omits
  // `changes_count` in some responses). Absence of evidence isn't evidence of
  // truncation, so this is not reported as partial.
  if (reportedFiles <= 0) {
    return { parsedFiles, reportedFiles, partial: false, reason: null };
  }
  if (metadata.changedFilesApproximate) {
    return {
      parsedFiles,
      reportedFiles,
      partial: true,
      reason:
        `The host reported "${reportedFiles}+" changed files — a floor, not a count, ` +
        `so it will not say how large this change actually is. ${parsedFiles} files ` +
        `were parsed from the diff, and there is no way to confirm from the response ` +
        `that they are all of them. Treat the diff below as possibly partial.`,
    };
  }
  if (parsedFiles < reportedFiles) {
    return {
      parsedFiles,
      reportedFiles,
      partial: true,
      reason:
        `The host reports ${reportedFiles} changed files but the diff contained ` +
        `only ${parsedFiles}. The diff below is partial.`,
    };
  }
  return { parsedFiles, reportedFiles, partial: false, reason: null };
}

export function parseDiffFiles(diff: string): ParsedDiffFile[] {
  const lines = diff.split('\n');
  const files: ParsedDiffFile[] = [];
  let currentChunk: string[] = [];
  let currentPath: string | null = null;
  let currentOldPath: string | null = null;
  let added = 0;
  let removed = 0;

  const flush = () => {
    if (currentPath && currentChunk.length > 0) {
      files.push({
        path: currentPath,
        oldPath: currentOldPath !== currentPath ? currentOldPath : null,
        rawChunk: currentChunk.join('\n'),
        added,
        removed,
      });
    }
    currentChunk = [];
    currentPath = null;
    currentOldPath = null;
    added = 0;
    removed = 0;
  };

  for (const line of lines) {
    // `diff --git a/<old> b/<new>` starts a new file entry.
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      flush();
      currentOldPath = header[1];
      currentPath = header[2];
      currentChunk = [line];
      continue;
    }
    if (currentPath) {
      currentChunk.push(line);
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    }
  }
  flush();
  return files;
}
