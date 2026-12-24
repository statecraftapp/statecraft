import { runtimeConfig } from '../../lib/runtimeConfig';

export interface RepoUrlValue {
  url: string;
  branch: string;
}

export const EMPTY_REPO_URL: RepoUrlValue = { url: '', branch: '' };

/**
 * A full address with a host and a path. https and http are always accepted.
 * SSH addresses (`git@host:org/repo.git` or `ssh://`) are accepted in Local
 * mode only, matching `backend/lib/repoUrl.ts`. The server checks the rest.
 */
export function isRepoUrl(url: string, allowSsh = runtimeConfig().localMode === true): boolean {
  const s = url.trim();
  if (/^https?:\/\/[^/\s]+\/\S+$/i.test(s)) return true;
  if (!allowSsh) return false;
  return /^ssh:\/\/[^/\s]+\/\S+$/i.test(s) || /^[A-Za-z0-9._-]+@[^/:\s]+:(?!\/)\S+$/.test(s);
}
