import type { Doc } from '../_generated/dataModel';
import { throwAppError } from './appErrors';
import { checkGitHostForSsrf, gitHostOptions, normalizeGitHost } from './ssrfGuard';
import { parseOwnerRepo } from './outboundRun';
import { parseRepoPath } from './repoPath';
import { githubHost } from './providerUrls';

type RepoSource = NonNullable<Doc<'designSystems'>['repoSource']>;

/**
 * Turn an SSH address in scp form (`git@host:org/repo.git`) into the
 * equivalent `ssh://` URL. Other input is returned unchanged.
 */
export function scpToSshUrl(raw: string): string {
  const m = /^([A-Za-z0-9._-]+)@([^/:\s]+):(?!\/)(\S+)$/.exec(raw.trim());
  return m ? `ssh://${m[1]}@${m[2]}/${m[3]}` : raw.trim();
}

/**
 * The repository a full address names, as a `repoSource`. Takes https and http
 * addresses with any port. In Local mode it also takes SSH addresses
 * (`git@host:org/repo.git` or `ssh://`), which the worker clones with the
 * user's own SSH setup.
 */
export function repoSourceFromUrl(
  repo: { url: string; branch?: string },
  from: 'manifest' | 'connect',
  resource = 'design-system',
): RepoSource {
  const badRepoUrl = (url: string, why: string): never =>
    throwAppError('VALIDATION', {
      resource,
      hint: 'bad-repo-url',
      message: from === 'manifest' ? `repo.url in statecraft.yaml is \`${url}\`. ${why}` : why,
    });
  const opts = gitHostOptions(process.env);
  let url: URL;
  try {
    url = new URL(scpToSshUrl(repo.url));
  } catch {
    return badRepoUrl(repo.url, 'Give the full address, for example https://github.com/acme/ui.');
  }
  const ssh = url.protocol === 'ssh:';
  if (ssh && !opts.allowSsh) {
    return badRepoUrl(repo.url, 'This server cannot use SSH addresses. Give the https address, for example https://github.com/acme/ui.');
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:' && !ssh) ||
    (!ssh && url.username) ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return badRepoUrl(repo.url, 'Give a plain address with no sign-in details, for example https://github.com/acme/ui.');
  }
  const rawHost = ssh
    ? `ssh://${url.username ? `${url.username}@` : ''}${url.host}`
    : `${url.protocol}//${url.host}`;
  const host = normalizeGitHost(rawHost);
  const guard = host ? checkGitHostForSsrf(host, opts) : null;
  if (!host || !guard?.ok) {
    return badRepoUrl(repo.url, guard?.message ?? 'Statecraft cannot fetch from that host.');
  }
  const repoPath = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const ref = repo.branch?.trim() || undefined;
  // An SSH address stays a plain git source even on GitHub, because the clone
  // must use the user's SSH setup rather than a GitHub App token.
  if (!ssh && normalizeGitHost(url.host) === githubHost()) {
    if (!parseOwnerRepo(repoPath)) {
      return badRepoUrl(repo.url, 'A GitHub address has an owner and a name, for example https://github.com/acme/ui.');
    }
    return { kind: 'github', repo: repoPath, ref };
  }
  const parsed = parseRepoPath(repoPath);
  if (!parsed) {
    return badRepoUrl(repo.url, 'The address must include the repository path, for example https://gitlab.com/acme/ui.');
  }
  return { kind: 'git', host, repoPath: parsed.path, ref };
}
