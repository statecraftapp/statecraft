export interface RepoUrlValue {
  url: string;
  branch: string;
}

export const EMPTY_REPO_URL: RepoUrlValue = { url: '', branch: '' };

/** A full https address with a host and a path. The server checks the rest. */
export function isRepoUrl(url: string): boolean {
  return /^https:\/\/[^/\s]+\/\S+$/.test(url.trim());
}
