// Repo-path parsing, shared by Backend and the journey-worker (issue #207).
//
// Dependency-free on purpose, with no backend/ and no node builtins, so the
// worker can import it across the package boundary exactly as it already imports
// `ssrfGuard.ts`. Before this module the same `owner/name` regex existed in
// eleven places (four in backend/, two in the worker, four in src/, one in Rust)
// and every one of them assumed a repo path is exactly two segments.
//
// A GitHub path is two segments; a GitLab path may be more. So this exposes two
// parsers rather than one loose one:
//
//   - `parseRepoPath`  — the general case. Two or more segments, which is what
//     a GitLab nested group (`group/subgroup/project`) needs.
//   - `parseOwnerRepo` — GitHub only. Exactly two. Keeping GitHub strict is
//     deliberate: loosening it there would accept paths the GitHub API cannot
//     address, and the failure would surface much later as a 404.
//
// The `split('/')[0]`-means-owner assumption that used to live alongside these
// regexes is the other half of the problem, and it is not generalized here:
// matching a namespace against a GitHub App installation is a GitHub-only
// concern, so it stays behind `githubOwnerOf`.

export interface ParsedRepoPath {
  /** Canonical path: trimmed, `.git` suffix removed. May contain slashes. */
  path: string;
  /** Every path segment, in order. Always length >= 2. */
  segments: string[];
  /** Everything before the last segment, joined. GitLab calls this the namespace. */
  namespace: string;
  /** The last segment: the project/repository itself. */
  name: string;
}

// One path segment: first and last char alphanumeric, `.`/`_`/`-` allowed in
// between. Matches the naming both GitHub and GitLab enforce, with a tightened
// boundary. A segment of exactly `..` fails the first-char rule, which is what
// keeps path traversal out; and because the class is `[A-Za-z0-9._-]` only,
// nothing shell-hostile (space, `;`, `$`, backtick, quote) can survive to reach
// a `git` argv or a REST path.
const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** A single segment, exported so callers can validate a name in isolation. */
export function isValidRepoSegment(seg: string): boolean {
  return SEGMENT.test(seg);
}

/**
 * Parse a repo path of two or more segments. Tolerates a trailing `.git` and
 * surrounding whitespace; rejects leading/trailing slashes, empty segments
 * (i.e. `//`), traversal, and anything outside the segment charset.
 *
 * `maxSegments` guards against a pathological deep path being interpolated into
 * a URL; GitLab itself caps nesting at 20 levels.
 */
export function parseRepoPath(spec: string, maxSegments = 20): ParsedRepoPath | null {
  const trimmed = spec.trim().replace(/\.git$/i, '');
  if (!trimmed || trimmed.length > 512) return null;
  // Reject leading/trailing slashes up front so we do not quietly "fix" a path
  // the user meant differently.
  if (trimmed.startsWith('/') || trimmed.endsWith('/')) return null;
  const segments = trimmed.split('/');
  if (segments.length < 2 || segments.length > maxSegments) return null;
  if (!segments.every(isValidRepoSegment)) return null;
  return {
    path: trimmed,
    segments,
    namespace: segments.slice(0, -1).join('/'),
    name: segments[segments.length - 1],
  };
}

/**
 * GitHub's stricter form: exactly `owner/name`. Returns null for anything else,
 * including a nested path that `parseRepoPath` would happily accept.
 *
 * Replaces the four near-identical copies that used to live in
 * `journeyImports.ts`, `designSystemImports.ts`, `prReviewRuns.ts` and here.
 */
export function parseOwnerRepo(spec: string): { owner: string; repo: string } | null {
  const parsed = parseRepoPath(spec, 2);
  if (!parsed || parsed.segments.length !== 2) return null;
  return { owner: parsed.segments[0], repo: parsed.segments[1] };
}

/**
 * The GitHub account a repo path belongs to: the key we match against
 * `githubInstallations[].accountLogin`.
 *
 * Named for what it is so it cannot be reached for on a non-GitHub path. That
 * was the bug this module exists to prevent: `spec.split('/')[0]` on
 * `group/subgroup/project` yields `"group"`, which matches no installation, and
 * the UI then reports that the App is not installed on an account the user never
 * named. For GitLab there is no installation to match, so there is nothing here
 * to generalize.
 */
export function githubOwnerOf(spec: string): string | null {
  return parseOwnerRepo(spec)?.owner ?? null;
}
