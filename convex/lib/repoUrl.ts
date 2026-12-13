import type { Doc } from '../_generated/dataModel';
import { throwAppError } from './appErrors';
import { gitHostOptions, parseRepoAddress } from './ssrfGuard';
import { parseOwnerRepo } from './outboundRun';
import { githubHost } from './providerUrls';

export { scpToSshUrl } from './ssrfGuard';

type RepoSource = NonNullable<Doc<'designSystems'>['repoSource']>;

/**
 * The repository a full address names, as a `repoSource`. Takes https and http
 * addresses with any port. In Local mode it also takes SSH addresses
 * (`git@host:org/repo.git` or `ssh://`), which the worker clones with the
 * user's own SSH setup. The address rules are `parseRepoAddress`.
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
  const address = parseRepoAddress(repo.url, gitHostOptions(process.env));
  if (!address.ok) {
    return badRepoUrl(repo.url, address.message ?? 'Statecraft cannot fetch from that host.');
  }
  const ref = repo.branch?.trim() || undefined;
  // An SSH address stays a plain git source even on GitHub, because the clone
  // must use the user's SSH setup rather than a GitHub App token.
  if (address.transport !== 'ssh' && address.host === githubHost()) {
    if (!parseOwnerRepo(address.path)) {
      return badRepoUrl(repo.url, 'A GitHub address has an owner and a name, for example https://github.com/acme/ui.');
    }
    return { kind: 'github', repo: address.path, ref };
  }
  return { kind: 'git', host: address.host, repoPath: address.path, ref };
}
