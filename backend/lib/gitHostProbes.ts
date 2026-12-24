// The requests that send a git access token to a git host.
//
// The worker runs these, not Backend. Backend cannot look up a host's address
// before it connects, so it cannot tell whether `http://git.corp:3000` is on a
// private network. The worker resolves the name, checks every address, and
// connects only to an address it checked (`services/journey-worker/src/
// gitHostRequests/guardedFetch.ts`). Backend queues a request and waits for the
// answer (`backend/gitHostRequests.ts`).
//
// Dependency-free apart from other dependency-free `backend/lib` modules, so
// the worker can import it. Every function takes the `fetch` to use. The
// worker passes its guarded one.

import { fetchRefAdvertisement, fetchRefs, type FetchLike, type RefsResult } from './refAdvertisement';
import { parseGitlabTokenSelf, type CredentialScheme } from './repoCredential';
import { gitHostBaseUrl } from './ssrfGuard';

export type { FetchLike } from './refAdvertisement';

/** The token schemes a stored connection can use. */
export type StoredAuthScheme = Extract<CredentialScheme, 'oauth2' | 'basic' | 'bearer'>;

export interface GitlabIdentity {
  label: string;
  externalUserId?: string;
  externalUsername?: string;
}

export interface GitlabTokenGrant {
  scope: 'read' | 'write';
  permissions: string[];
}

// For the enrichment probes only. A network failure there means "do not
// know", never a reason to refuse a credential that has been proved to work.
async function tryFetch(fetchImpl: FetchLike, url: string, init: { headers: Record<string, string> }): Promise<Response | null> {
  try {
    return await fetchImpl(url, init);
  } catch {
    return null;
  }
}

/**
 * Who does this token belong to? Best-effort; nothing depends on the answer.
 *
 * `/api/v4/user` answers for legacy PATs (`PRIVATE-TOKEN`), OAuth access tokens
 * (`Bearer`), and any fine-grained token carrying `read_user`. It gives a nicer
 * connection label than the bare host, and confirms the host is a GitLab.
 *
 * It does not verify the credential: a fine-grained token scoped to one project
 * can clone while this returns 403. Null means there is no identity to show,
 * never that the token is bad.
 */
export async function probeGitlabIdentity(
  host: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<GitlabIdentity | null> {
  const attempts: Array<Record<string, string>> = [{ 'private-token': token }, { authorization: `Bearer ${token}` }];
  for (const headers of attempts) {
    const res = await tryFetch(fetchImpl, `${gitHostBaseUrl(host)}/api/v4/user`, { headers });
    if (!res?.ok) continue;
    const json = (await res.json().catch(() => null)) as { id?: number; username?: string } | null;
    if (!json?.username) continue;
    return {
      label: json.username,
      externalUserId: json.id != null ? String(json.id) : undefined,
      externalUsername: json.username,
    };
  }
  return null;
}

/**
 * What is this token allowed to do?
 *
 * `GET /personal_access_tokens/self` reports `scopes[]` for a legacy token. For
 * a fine-grained token it says only `granular: true`, and
 * `GET /personal_access_tokens/:id` gives the permission list, so that is
 * asked too.
 *
 * Null is the normal case, not an error. Introspection needs its own
 * permission, is missing before GitLab 19.2, and means nothing off GitLab.
 * Callers read null as "unknown".
 */
export async function introspectGitlabToken(
  host: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<GitlabTokenGrant | null> {
  const attempts: Array<Record<string, string>> = [{ 'private-token': token }, { authorization: `Bearer ${token}` }];
  for (const headers of attempts) {
    const res = await tryFetch(fetchImpl, `${gitHostBaseUrl(host)}/api/v4/personal_access_tokens/self`, {
      headers: { ...headers, accept: 'application/json' },
    });
    if (!res?.ok) continue;
    const self = (await res.json().catch(() => null)) as { id?: number } | null;
    let body: unknown = self;
    if (typeof self?.id === 'number') {
      const byId = await tryFetch(fetchImpl, `${gitHostBaseUrl(host)}/api/v4/personal_access_tokens/${self.id}`, {
        headers: { ...headers, accept: 'application/json' },
      });
      if (byId?.ok) body = (await byId.json().catch(() => null)) ?? self;
    }
    const parsed = parseGitlabTokenSelf(body);
    if (parsed) return parsed;
  }
  return null;
}

export type CredentialCheck =
  | { ok: false; error: 'unreachable' | 'rejected' }
  | { ok: true; identity: GitlabIdentity | null; grant: GitlabTokenGrant | null };

/**
 * Check a credential before it is stored.
 *
 * One request decides: the git smart-HTTP ref discovery for `repoPath`,
 * signed in exactly the way a clone will be. It needs only read access to the
 * code, which any useful token has.
 *
 * The rest is enrichment and cannot fail the check. The GitLab identity probe
 * runs on every host, because a host that answers it is a GitLab, which
 * unlocks merge requests. The permission check runs when the host is a GitLab.
 */
export async function checkGitCredential(
  args: {
    host: string;
    repoPath: string;
    scheme: StoredAuthScheme;
    username?: string;
    token: string;
    provider: 'gitlab' | 'generic';
  },
  fetchImpl: FetchLike,
): Promise<CredentialCheck> {
  const res = await fetchRefAdvertisement(
    {
      host: args.host,
      repoPath: args.repoPath,
      credential: { accessToken: args.token, scheme: args.scheme, username: args.username },
    },
    fetchImpl,
  );
  if (!res.ok) return { ok: false, error: res.error === 'unreachable' ? 'unreachable' : 'rejected' };
  const identity = await probeGitlabIdentity(args.host, args.token, fetchImpl);
  const isGitlab = identity !== null || args.provider === 'gitlab';
  const grant = isGitlab ? await introspectGitlabToken(args.host, args.token, fetchImpl) : null;
  return { ok: true, identity, grant };
}

export interface RepoListing {
  fullName: string;
  private: boolean;
  language: string | null;
}

const PAGE_CAP = 5;

/**
 * Projects the token's user is a member of on a GitLab, most recently active
 * first. Capped at 5 pages of 100.
 */
export async function listGitlabProjects(host: string, token: string, fetchImpl: FetchLike): Promise<RepoListing[]> {
  const projects: RepoListing[] = [];
  for (let page = 1; page <= PAGE_CAP; page++) {
    const u = new URL(`${gitHostBaseUrl(host)}/api/v4/projects`);
    u.searchParams.set('membership', 'true');
    u.searchParams.set('simple', 'true');
    u.searchParams.set('order_by', 'last_activity_at');
    u.searchParams.set('per_page', '100');
    u.searchParams.set('page', String(page));
    const res = await fetchImpl(u.toString(), { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) break;
    const rows = (await res.json().catch(() => null)) as Array<{ path_with_namespace?: string; visibility?: string }> | null;
    if (!rows?.length) break;
    for (const r of rows) {
      if (!r.path_with_namespace) continue;
      // GitLab's `internal` visibility is not world-readable, so it counts as private.
      projects.push({ fullName: r.path_with_namespace, private: r.visibility !== 'public', language: null });
    }
    if (rows.length < 100) break;
  }
  return projects;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'statecraft',
  };
}

/** `GET /user` on a GitHub API, for a personal access token. */
export async function githubTokenUser(
  apiUrl: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<{ status: number; login?: string; id?: number }> {
  const res = await fetchImpl(`${apiUrl}/user`, { headers: githubHeaders(token) });
  if (!res.ok) return { status: res.status };
  const json = (await res.json().catch(() => null)) as { id?: number; login?: string } | null;
  return { status: res.status, login: json?.login, id: json?.id };
}

/**
 * Repositories a GitHub personal access token can see, most recently pushed
 * first. Capped at 5 pages of 100. `unauthorized` means GitHub refused the
 * token, so the connection needs reconnecting.
 */
export async function listGithubTokenRepos(
  apiUrl: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<{ unauthorized: boolean; repos: RepoListing[] }> {
  const repos: RepoListing[] = [];
  for (let page = 1; page <= PAGE_CAP; page++) {
    const u = new URL(`${apiUrl}/user/repos`);
    u.searchParams.set('per_page', '100');
    u.searchParams.set('sort', 'pushed');
    u.searchParams.set('page', String(page));
    const res = await fetchImpl(u.toString(), { headers: githubHeaders(token) });
    if (res.status === 401) return { unauthorized: true, repos };
    if (!res.ok) break;
    const rows = (await res.json().catch(() => null)) as Array<{
      full_name?: string;
      private?: boolean;
      language?: string | null;
    }> | null;
    if (!rows?.length) break;
    for (const r of rows) {
      if (!r.full_name) continue;
      repos.push({ fullName: r.full_name, private: !!r.private, language: r.language ?? null });
    }
    if (rows.length < 100) break;
  }
  return { unauthorized: false, repos };
}

/**
 * One request for the worker to send. `target` is a stored git host, or for
 * the GitHub kinds the GitHub API address. `token` is the plaintext token. It
 * exists only in the worker's memory and in the encrypted queue row.
 */
export type GitHostJob =
  | {
      kind: 'verify';
      target: string;
      repoPath: string;
      scheme: StoredAuthScheme;
      username?: string;
      provider: 'gitlab' | 'generic';
      token: string;
    }
  | { kind: 'gitlabProjects'; target: string; token: string }
  | { kind: 'githubUser'; target: string; token: string }
  | { kind: 'githubRepos'; target: string; token: string }
  | { kind: 'refs'; target: string; repoPath: string; scheme: CredentialScheme; username?: string; token: string };

/** Why the worker did not send a request, or why it failed. */
export type GitHostJobFailure = {
  ok: false;
  reason: 'blocked_host' | 'insecure_http' | 'unreachable' | 'redirect' | 'failed';
  message: string;
};

/** What the worker found. Holds no token. */
export type GitHostJobResult =
  | GitHostJobFailure
  | { ok: true; kind: 'verify'; check: CredentialCheck }
  | { ok: true; kind: 'gitlabProjects'; projects: RepoListing[] }
  | { ok: true; kind: 'githubUser'; user: { status: number; login?: string; id?: number } }
  | { ok: true; kind: 'githubRepos'; listing: { unauthorized: boolean; repos: RepoListing[] } }
  | { ok: true; kind: 'refs'; refs: RefsResult };

/** The address a job's requests start from, for the worker's address check. */
export function jobBaseUrl(job: Pick<GitHostJob, 'kind' | 'target'>): string {
  return job.kind === 'githubUser' || job.kind === 'githubRepos' ? job.target : gitHostBaseUrl(job.target);
}

/** Send one job's requests with `fetchImpl`. */
export async function runGitHostJob(job: GitHostJob, fetchImpl: FetchLike): Promise<GitHostJobResult> {
  switch (job.kind) {
    case 'verify':
      return {
        ok: true,
        kind: 'verify',
        check: await checkGitCredential(
          {
            host: job.target,
            repoPath: job.repoPath,
            scheme: job.scheme,
            username: job.username,
            token: job.token,
            provider: job.provider,
          },
          fetchImpl,
        ),
      };
    case 'gitlabProjects':
      return { ok: true, kind: 'gitlabProjects', projects: await listGitlabProjects(job.target, job.token, fetchImpl) };
    case 'githubUser':
      return { ok: true, kind: 'githubUser', user: await githubTokenUser(job.target, job.token, fetchImpl) };
    case 'githubRepos':
      return { ok: true, kind: 'githubRepos', listing: await listGithubTokenRepos(job.target, job.token, fetchImpl) };
    case 'refs':
      return {
        ok: true,
        kind: 'refs',
        refs: await fetchRefs(
          {
            host: job.target,
            repoPath: job.repoPath,
            credential: { accessToken: job.token, scheme: job.scheme, username: job.username },
          },
          fetchImpl,
        ),
      };
  }
}
