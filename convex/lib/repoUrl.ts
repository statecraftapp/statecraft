import type { Doc } from '../_generated/dataModel';
import { throwAppError } from './appErrors';
import { checkGitHostForSsrf, normalizeGitHost, privateHostsAllowed } from './ssrfGuard';
import { parseOwnerRepo } from './outboundRun';
import { parseRepoPath } from './repoPath';

type RepoSource = NonNullable<Doc<'designSystems'>['repoSource']>;

/** The repository a full https address names, as a `repoSource`. */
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
  let url: URL;
  try {
    url = new URL(repo.url);
  } catch {
    return badRepoUrl(repo.url, 'Give the full address, for example https://github.com/acme/ui.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return badRepoUrl(repo.url, 'Give a plain https address with no sign-in details, for example https://github.com/acme/ui.');
  }
  const host = normalizeGitHost(url.host);
  const guard = host ? checkGitHostForSsrf(host, { allowPrivate: privateHostsAllowed(process.env) }) : null;
  if (!host || !guard?.ok) {
    return badRepoUrl(repo.url, guard?.message ?? 'Statecraft cannot fetch from that host.');
  }
  const repoPath = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const ref = repo.branch?.trim() || undefined;
  if (host === 'github.com') {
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

