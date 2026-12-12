// Where GitHub and GitLab live for this server. Operator settings, so a team
// server can use GitHub Enterprise Server or a GitLab it hosts itself.
//
// - `GITHUB_URL`: GitHub's web address. Default `https://github.com`.
// - `GITHUB_API_URL`: GitHub's REST API. Default `https://api.github.com`.
//   On GitHub Enterprise Server it is `https://<host>/api/v3`.
// - `GITLAB_URL`: the GitLab that "Connect GitLab" signs in to. Default
//   `https://gitlab.com`.
//
// Dependency-free, like `ssrfGuard.ts`, so the worker and the browser bundle
// can import it. In the browser there is no `process`, so the defaults apply.

import { normalizeGitHost } from './ssrfGuard';

type Env = Record<string, string | undefined>;

function runtimeEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

function setting(env: Env, name: string, fallback: string): string {
  const v = env[name]?.trim().replace(/\/+$/, '');
  return v ? v : fallback;
}

/** GitHub's web address, with no trailing slash. */
export function githubWebUrl(env: Env = runtimeEnv()): string {
  return setting(env, 'GITHUB_URL', 'https://github.com');
}

/** GitHub's REST API address, with no trailing slash. */
export function githubApiUrl(env: Env = runtimeEnv()): string {
  return setting(env, 'GITHUB_API_URL', 'https://api.github.com');
}

/** The address of the GitLab that "Connect GitLab" signs in to, with no trailing slash. */
export function gitlabUrl(env: Env = runtimeEnv()): string {
  return setting(env, 'GITLAB_URL', 'https://gitlab.com');
}

/** GitHub's git host in the stored form (see `normalizeGitHost`). `github.com` by default. */
export function githubHost(env: Env = runtimeEnv()): string {
  return normalizeGitHost(githubWebUrl(env)) ?? 'github.com';
}

/** The sign-in GitLab's git host in the stored form. `gitlab.com` by default. */
export function gitlabHost(env: Env = runtimeEnv()): string {
  return normalizeGitHost(gitlabUrl(env)) ?? 'gitlab.com';
}
