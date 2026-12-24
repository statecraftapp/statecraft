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
  // True when the host told us `changedFiles` is a floor rather than a count:
  // GitLab answers `changes_count` as `"<n>+"` instead of a number. GitHub
  // always gives an exact count, so this is always false there.
  //
  // The threshold is not a fixed file count. Measured on gitlab.com 2026-07-22
  // against a real MR (registry row P16), because two successive readings of
  // GitLab's docs both predicted this wrongly:
  //
  //   120 files x 1 line    ->  "120"    exact
  //   1,001 files x 1 line  ->  "1001"   exact, past the documented 1,000-file
  //                                      hard limit, and still exact
  //   120 files x 2,500 lines (11.5 MB)  ->  "39+"
  //
  // The suffix tracks diff size: the number it carries is how many files
  // GitLab persisted before the stored diff overflowed (39 here, not a
  // constant). Parse it rather than assuming a threshold (`parseInt` +
  // `endsWith('+')` below do exactly that).
  //
  // `raw_diffs` is a separate source from `changes_count`: in all three cases
  // above it returned every file, complete, including the 11.5 MB one that
  // reported "39+". The count reflects the persisted merge-request diff; the
  // endpoint recomputes from git. A floor here is evidence that we cannot
  // confirm completeness, not evidence of truncation, which is how
  // `assessDiffCoverage` treats it.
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
 * Did we get the whole diff, or only as much of it as the host felt like
 * sending?
 *
 * Our own `MAX_PR_DIFF_BYTES` cap refuses rather than truncates: an
 * over-large diff throws a 413 and the run fails visibly. GitLab's
 * server-side limits work differently: `raw_diffs` is documented as subject
 * to merge-request diff limits, and past them it "returns limited results",
 * a blob that is shorter than the truth but perfectly well-formed. It parses
 * cleanly and nothing about it looks wrong.
 *
 * This codebase already avoided a related failure once: `/changes` was
 * rejected because a diff that parses to zero files makes a review that
 * surveyed nothing look like a review that found nothing. A truncated diff
 * is the same problem at a smaller scale: the agent surveys 100 of 300 files
 * and reports on them with total confidence.
 *
 * So this function compares what we parsed against what the host claims
 * exists. Either of two signals is sufficient:
 *   - GitLab flagged the count itself as approximate (`changes_count: "<n>+"`).
 *   - We parsed fewer files than the host reported.
 *
 * The reverse (parsed > reported) is not treated as partial: GitHub counts a
 * rename as one file where the diff carries both paths, so a small overshoot
 * is normal and means we have more than enough, not less.
 *
 * The approximate branch is checked first and deliberately ignores that
 * rule. Overshooting an exact count is evidence of completeness; overshooting
 * a floor is not, because the host will not say what the true total was.
 *
 * Measured cost (P16, gitlab.com, 2026-07-22): a real 11.5 MB MR reported
 * `changes_count: "39+"` while `raw_diffs` returned all 120 of its files,
 * complete. This function correctly calls that partial, which is a false
 * positive here since the diff was whole. It is unavoidable: from inside the
 * response there is nothing that distinguishes "39+, and you have all of
 * them" from "39+, and you have half", so the agent is warned off a
 * completeness claim it would have been entitled to make.
 *
 * That cost is worth accepting because the failure modes are asymmetric: our
 * own MAX_PR_DIFF_BYTES cap refuses with a 413 and fails visibly, where
 * GitLab answers 200 with no indication in the diff itself. A partial
 * preview of a 300-file MR is still worth having; a confidently wrong one is
 * not.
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
