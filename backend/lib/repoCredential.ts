// The credential contract between Backend (which knows providers) and the
// journey-worker (which knows transports), from issue #207.
//
// Dependency-free, like `ssrfGuard.ts` and `repoPath.ts`, so the worker imports
// this exact file rather than keeping a parallel copy of the types. That matters
// more than usual here: the thing being agreed on is how a secret gets embedded
// in a URL, and a drifted copy would fail as an auth error at clone time with
// nothing pointing at the mismatch.
//
// The architectural line this file draws:
//
//   Backend resolves `RepoRef → RepoCredential`. All of the GitHub-App-vs-PAT-vs-
//   GitLab-OAuth logic lives there, in `lib/gitCredential.ts`.
//
//   The worker takes a `RepoCredential` and clones. It does not ask which host
//   this is. Before #207 every clone site branched on `kind === 'github'`; now
//   they branch on remote-vs-relay, and the provider is a detail of the token.

import { githubHost } from './providerUrls';
import { gitHostBaseUrl, parseGitHost } from './ssrfGuard';

/** How a token is presented to git in the URL's userinfo slot. */
export type CredentialScheme =
  // GitHub's documented placeholder username for a token-as-password.
  | 'x-access-token'
  // GitLab's, for both OAuth access tokens and PATs.
  | 'oauth2'
  // `<username>:<token>`: Bitbucket app passwords, Gitea, most self-hosted.
  | 'basic'
  // Token-as-password with a fixed placeholder user.
  | 'bearer';

/** Why a run cannot proceed with the credential it has. Drives the UI's CTA. */
export type CredentialBlockedReason =
  // GitHub App installation exists but is suspended.
  | 'suspended'
  // The repo is not in the GitHub App installation's selected set.
  | 'repo_not_in_install'
  // The credential is read-only but the operation writes. For GitHub this is a
  // scope mint failure; for GitLab it is a `grantedScope: 'read'` connection
  // being asked to open a merge request. Same CTA either way: re-authorize.
  | 'needs_write'
  // A stored connection went bad: token revoked, refresh rotation lost, or host
  // rejecting it. The connection row carries `requiresReconnect`.
  | 'reconnect'
  // The host uses http and does not have a loopback or private address, so the
  // token would cross the network unencrypted. See `checkGitHostTokenTransport`.
  | 'insecure_http';

/**
 * Where a credential came from. `installation` is a GitHub App installation
 * token. `connection` is a stored `gitConnections` credential: on github.com
 * that is the user's personal access token. Write-error copy depends on it,
 * because the fix for an App is on GitHub and the fix for a token is the token.
 */
export type CredentialScope = 'installation' | 'connection';

export type RepoCredential =
  | {
      accessToken: string;
      scheme: CredentialScheme;
      /** Only meaningful for `scheme: 'basic'`. */
      username?: string;
      host: string;
      scope: CredentialScope;
      requiresReconnect: false;
    }
  | {
      accessToken: null;
      host: string;
      scope: CredentialScope;
      requiresReconnect: true;
      reason: CredentialBlockedReason;
      /**
       * GitLab fine-grained permission names the connection provably lacks.
       * Set only when we introspected the token and can name them; absent
       * everywhere else, including every GitHub path, since a guess here would
       * be less useful than the generic message it replaces.
       */
      missingPermissions?: string[];
    };

/** The stored shape every table's `repoSource` narrows to for credential resolution. */
export interface RepoRef {
  kind: 'github' | 'git' | 'folder' | 'local';
  /** kind: 'github': strictly `owner/name`. */
  repo?: string | null;
  /** kind: 'git': canonical host. */
  host?: string | null;
  /** kind: 'git': may contain slashes (GitLab nested groups). */
  repoPath?: string | null;
  gitProvider?: 'gitlab' | 'generic' | null;
  connectionId?: string | null;
}

/** GitHub's host (`GITHUB_URL`) for the App path; the connection's host otherwise. */
export function hostOfRepoRef(ref: RepoRef): string | null {
  if (ref.kind === 'github') return githubHost();
  if (ref.kind === 'git') return ref.host ?? null;
  return null;
}

/** The path segment of the clone URL, whichever arm supplied it. */
export function pathOfRepoRef(ref: RepoRef): string | null {
  if (ref.kind === 'github') return ref.repo ?? null;
  if (ref.kind === 'git') return ref.repoPath ?? null;
  return null;
}

/**
 * The username half of the URL userinfo, for a given scheme.
 *
 * Split out of `buildCloneUrl` because the connect-time verification probe
 * (`gitConnections.probeGitSmartHttp`) has to send the same Basic credentials
 * the clone will later derive. That identity is what makes the probe a dress
 * rehearsal rather than a guess. Two hardcoded copies of this string would
 * drift with no error and present as a 401 at clone time on a credential we had
 * just told the user was verified.
 */
export function userinfoUserFor(scheme: CredentialScheme, username?: string): string {
  if (scheme === 'basic') return username ?? 'git';
  if (scheme === 'oauth2') return 'oauth2';
  if (scheme === 'x-access-token') return 'x-access-token';
  return 'x-token-auth';
}

/**
 * Build the clone URL, embedding the credential in the userinfo slot.
 *
 * This is the single place that decides userinfo format. Getting it wrong is a
 * 401 from a host with no hint as to which half was wrong, so it lives here and
 * both sides call it.
 *
 * Passing no credential yields the canonical anonymous URL, which is all a
 * public repo needs on any host, and is what journey-import falls back to when
 * no credential resolves.
 *
 * The token is `encodeURIComponent`-escaped: GitLab PATs and OAuth tokens can
 * contain `-` and `_` safely, but a Bitbucket app password or a self-hosted
 * token may contain `@` or `:`, which would otherwise re-split the URL.
 *
 * The host is in its stored form (see `ssrfGuard.normalizeGitHost`), so it may
 * name http, a port, or SSH. An SSH URL never carries a token: git signs in
 * with the user's own SSH setup, which only Local mode has.
 */
export function buildCloneUrl(args: {
  host: string;
  repoPath: string;
  credential?: { accessToken: string; scheme: CredentialScheme; username?: string } | null;
}): string {
  const canonical = canonicalCloneUrl(args.host, args.repoPath);
  const cred = args.credential;
  const parts = parseGitHost(args.host);
  if (!cred?.accessToken || !parts || parts.transport === 'ssh') return canonical;
  const token = encodeURIComponent(cred.accessToken);
  const rawUser = userinfoUserFor(cred.scheme, cred.username);
  const user = cred.scheme === 'basic' ? encodeURIComponent(rawUser) : rawUser;
  const port = parts.port ? `:${parts.port}` : '';
  return `${parts.transport}://${user}:${token}@${parts.hostname}${port}/${withoutGitSuffix(args.repoPath)}.git`;
}

/** The same URL with no credential in it, which `origin` is reset to post-clone. */
export function canonicalCloneUrl(host: string, repoPath: string): string {
  return `${gitHostBaseUrl(host)}/${withoutGitSuffix(repoPath)}.git`;
}

/** The repository path with no trailing `.git`, so the clone URL never ends in `.git.git`. */
function withoutGitSuffix(repoPath: string): string {
  return repoPath.replace(/\.git$/i, '');
}

/**
 * Does this operation need write access?
 *
 * Both arms are driven by the same `permissions` map the GitHub App path
 * already uses (`{ contents: 'read' }`, `{ issues: 'write', contents: 'read' }`,
 * …), so callers do not grow a second "and also, is this a write?" argument
 * that could disagree with the first.
 */
export function permissionsNeedWrite(permissions: Record<string, string>): boolean {
  return Object.values(permissions).some((p) => p === 'write');
}

/**
 * The same operation, expressed as GitLab fine-grained permission names.
 *
 * GitLab's granular personal access tokens (beta 18.10, GA 19.2) grant
 * `resource: action` pairs whose wire names come from
 * `config/authz/permissions/<resource>/<action>.yml`. Because the caller
 * already declares what it is about to do as a GitHub-shaped permission map,
 * the translation is free, and it lets the gate be as granular as the token
 * rather than collapsing everything to one read/write bit.
 *
 * Deliberately conservative in both directions:
 *
 * - It lists what the code in `outbound/gitlabApi.ts` and `prReview/prApi.ts`
 *   actually calls, so a refusal names a permission the run would have used.
 *   Adding a speculative one would block a token that works.
 * - `contents: 'read'` maps to `download_code` only. A clone is all a read run
 *   does on a git host; the REST reads below it are write-path preflights.
 */
export function gitlabPermissionsFor(permissions: Record<string, string>): string[] {
  const needed = new Set<string>();
  for (const [resource, level] of Object.entries(permissions)) {
    const write = level === 'write';
    switch (resource) {
      case 'contents':
        // Every run clones. A write run additionally commits, and GitLab's
        // batched commit endpoint probes each path's existence first.
        needed.add('download_code');
        if (write) {
          needed.add('create_commit');
          needed.add('read_branch');
          needed.add('read_repository');
        }
        break;
      case 'pull_requests':
        // Read: PR review fetches the MR and its `/raw_diffs`.
        needed.add('read_merge_request');
        if (write) {
          needed.add('create_merge_request');
          // The reuse-an-open-MR path PUTs title/description.
          needed.add('update_merge_request');
        }
        break;
      case 'issues':
        // Issues and merge-request notes are both `work_item` on GitLab.
        needed.add('read_work_item');
        if (write) {
          needed.add('create_work_item');
          needed.add('update_work_item');
        }
        break;
      // `metadata: 'read'` has no GitLab counterpart. It exists to make a
      // GitHub App token mintable at all, and needs no granular permission.
      default:
        break;
    }
  }
  return [...needed].sort();
}

/**
 * Which of `needed` a connection provably lacks.
 *
 * `granted` is what `personal_access_tokens/self` reported. An empty or absent
 * grant list means introspection failed rather than that the token has no
 * permissions, so callers must not treat it as a refusal. See
 * `gitCredential.resolveStoredCredential`.
 */
export function missingGitlabPermissions(granted: string[], needed: string[]): string[] {
  const have = new Set(granted);
  return needed.filter((p) => !have.has(p));
}

/**
 * Read a `GET /personal_access_tokens/self` body into what the token may do.
 *
 * Split from the request so the interesting half, which of two response shapes
 * arrived and what each means, is a pure function with assertions in
 * `scripts/check-repo-guards.ts` rather than something only a live GitLab can
 * exercise.
 *
 * Returns null for "this body tells us nothing", which callers must read as
 * unknown rather than as a token with no permissions.
 */
export function parseGitlabTokenSelf(
  body: unknown,
): { scope: 'read' | 'write'; permissions: string[] } | null {
  const json = body as { scopes?: unknown; granular_scopes?: unknown; granular?: unknown } | null;
  if (!json || typeof json !== 'object') return null;

  // Fine-grained (GitLab 19.2+): the union of every granular scope's
  // permissions. We do not try to match `project_id` against the repo being
  // connected, because resolving a path to an id needs `read_project`, which a
  // minimal token also lacks, so the check would fail for the tokens it exists
  // to serve. Union membership is the limit of what can be known here, and
  // still more than the "assume write" it replaces.
  if (Array.isArray(json.granular_scopes)) {
    const permissions = [
      ...new Set(
        json.granular_scopes.flatMap((g) => {
          const perms = (g as { permissions?: unknown } | null)?.permissions;
          return Array.isArray(perms) ? perms.filter((p): p is string => typeof p === 'string') : [];
        }),
      ),
    ].sort();
    if (permissions.length === 0) return null;
    return {
      scope: permissions.some((p) => p.startsWith('create_') || p.startsWith('update_'))
        ? 'write'
        : 'read',
      permissions,
    };
  }

  // Legacy: `api` is the only scope that can open a merge request or an issue.
  // `write_repository` is git-push only and documented as not supporting API
  // authentication, so it does not qualify.
  //
  // No permission list is recorded. A legacy token's reach is not expressible
  // in fine-grained names, and inventing a mapping would make the resolver
  // refuse on names GitLab never checked.
  const scopes = Array.isArray(json.scopes)
    ? json.scopes.filter((s): s is string => typeof s === 'string')
    : [];
  if (scopes.length === 0) return null;

  // A fine-grained token reports `scopes: ['granular']` plus `granular: true`.
  // That is a marker saying the real grant is in `granular_scopes`, not a scope
  // itself. Reaching here holding the marker means the permission list is the
  // one thing we did not get, and running the marker through the legacy branch
  // below would answer `read` for a token that may hold every write permission
  // GitLab has, refusing a merge request at create on a working token with
  // nothing the user can do about it.
  //
  // Measured on gitlab.com 2026-07-22: `GET /personal_access_tokens/self`
  // returns exactly this and omits `granular_scopes` entirely, while
  // `GET /personal_access_tokens/:id` returns the same row with it. Unknown is
  // the honest answer here; `verifyCredential` defaults it to write.
  if (json.granular === true || scopes.includes('granular')) return null;

  return { scope: scopes.includes('api') ? 'write' : 'read', permissions: [] };
}

/**
 * Permission names as GitLab's own token UI labels them: `create_merge_request`
 * → `Merge Request: Create`. Without this a user is told to grant a string that
 * appears nowhere on the page they have to go and grant it on.
 *
 * The first underscore-separated token is the action and the rest is the
 * resource, which holds for every name `gitlabPermissionsFor` produces. Those
 * are the only names that reach here, since we render what we asked for rather
 * than what GitLab sent.
 */
export function describeGitlabPermissions(names: string[]): string {
  return names
    .map((name) => {
      const cut = name.indexOf('_');
      if (cut < 1) return name;
      const action = name.slice(0, cut);
      const resource = name.slice(cut + 1).split('_');
      return `${resource.map(titleCase).join(' ')}: ${titleCase(action)}`;
    })
    .join(', ');
}

function titleCase(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Narrow a stored `repoSource` object to the `RepoRef` the resolver accepts.
 *
 * Every run table stores the same field names but TypeScript sees each one as
 * its own anonymous object type, so this is the single cast-free funnel,
 * replacing seven structurally-identical inline literals.
 */
export function toRepoRef(
  source:
    | {
        kind: 'github' | 'git' | 'folder' | 'local';
        repo?: string;
        host?: string;
        repoPath?: string;
        gitProvider?: 'gitlab' | 'generic';
        connectionId?: string;
      }
    | null
    | undefined,
): RepoRef | null {
  if (!source) return null;
  return {
    kind: source.kind,
    repo: source.repo ?? null,
    host: source.host ?? null,
    repoPath: source.repoPath ?? null,
    gitProvider: source.gitProvider ?? null,
    connectionId: source.connectionId ?? null,
  };
}
