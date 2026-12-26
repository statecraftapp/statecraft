// Dependency-free credential contract shared by Backend (`lib/gitCredential.ts`,
// which resolves `RepoRef → RepoCredential`) and `journey-worker` (which clones
// using `RepoCredential` without branching on provider). Both import this file
// directly so URL userinfo encoding cannot drift between them.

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
 * Username half of the URL userinfo for a given scheme. Shared with
 * `gitConnections.probeGitSmartHttp` so connect-time probes send the exact
 * Basic auth identity that clone derives.
 */
export function userinfoUserFor(scheme: CredentialScheme, username?: string): string {
  if (scheme === 'basic') return username ?? 'git';
  if (scheme === 'oauth2') return 'oauth2';
  if (scheme === 'x-access-token') return 'x-access-token';
  return 'x-token-auth';
}

/**
 * Build the clone URL with the credential embedded in the userinfo slot.
 * Passing no credential returns the canonical anonymous URL. Escapes tokens
 * with `encodeURIComponent` so `@` or `:` cannot re-split the URL. SSH hosts
 * never embed tokens (git uses the user's local SSH setup).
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
 * Translate a GitHub-shaped permission map into GitLab fine-grained permission
 * wire names (`config/authz/permissions/<resource>/<action>.yml`). Lists only
 * permissions actually called by `outbound/gitlabApi.ts` and `prReview/prApi.ts`
 * (`contents: 'read'` maps to `download_code` only) so valid tokens are not blocked.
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
 * Parse a `GET /personal_access_tokens/self` response into token capabilities.
 * Returns `null` when the body is indeterminate (callers treat as unknown, not
 * zero-permission). Pure function tested by `scripts/check-repo-guards.ts`.
 */
export function parseGitlabTokenSelf(
  body: unknown,
): { scope: 'read' | 'write'; permissions: string[] } | null {
  const json = body as { scopes?: unknown; granular_scopes?: unknown; granular?: unknown } | null;
  if (!json || typeof json !== 'object') return null;

  // Fine-grained tokens: union of all `granular_scopes` permissions (we don't
  // match `project_id` because resolving a path requires `read_project`, which
  // minimal tokens lack).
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

  // Legacy tokens: only `api` can open MRs/issues (`write_repository` is git-push
  // only). No fine-grained permission list is fabricated.
  const scopes = Array.isArray(json.scopes)
    ? json.scopes.filter((s): s is string => typeof s === 'string')
    : [];
  if (scopes.length === 0) return null;

  // `scopes: ['granular']` / `granular: true` without `granular_scopes` means
  // the endpoint omitted the real grant; return `null` rather than misclassifying
  // a write-capable token as `read` (`verifyCredential` defaults unknown to write).
  if (json.granular === true || scopes.includes('granular')) return null;

  return { scope: scopes.includes('api') ? 'write' : 'read', permissions: [] };
}

/**
 * Format GitLab permission wire names to match GitLab's token UI labels
 * (`create_merge_request` → `Merge Request: Create`). Assumes `<action>_<resource>`
 * shape, which holds for all names produced by `gitlabPermissionsFor`.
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
