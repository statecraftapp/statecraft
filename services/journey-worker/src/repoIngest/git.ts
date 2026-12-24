// Shallow-clone a repo from any git host into a temp directory the agent loop
// can read. Was `github.ts` until issue #207. Hosts use https or http on any
// port. In Local mode they may also use SSH, which signs in with the user's
// own SSH agent and git config (see `gitEnv`).
//
// This module contains no GitHub logic. It takes a host, a path and a
// credential, and clones. Which host that is, and how the credential was
// obtained (a GitHub App installation token minted from a private key, a stored
// GitLab OAuth token, a PAT for someone's self-hosted Gitea) is resolved
// entirely in Backend (`backend/lib/gitCredential.ts`) and arrives here as an
// opaque `{ scheme, token, username }`. The clone URL is built by the shared
// `buildCloneUrl` rather than by string concatenation here, so the two sides
// cannot disagree about userinfo format.
//
// Uses `git clone --depth 1 --filter=blob:none --no-tags`, then a best-effort
// `git submodule update --init` per submodule (see `initSubmodules`), because a
// shallow clone leaves them empty and some repos keep their whole layout /
// styling surface in one. The token goes in the
// URL credential slot; it never lands in the clone's `.git/config` because git
// rewrites the URL to canonical form after fetch, and we overwrite
// `origin.url` afterwards anyway.
//
// A dumb-http git server (one that serves the repository as plain files)
// cannot serve a shallow clone. When git says so, the clone or fetch runs once
// more without `--depth`, and `ClonedRepo.notes` says so for the run log.
//
// With no credential the clone runs anonymously, which is all a public repo
// needs on any host. If an anonymous clone 404s the repo is most likely private,
// and `classifyCloneError` says so in terms of whichever host it is.
//
// Clones are kept between runs (`repoCache.ts`): one checkout per repository,
// keyed by its normalised URL, under the worker's cache directory. Each run
// takes the repository's lock, fetches the ref it needs into the existing
// checkout, and releases the lock in `cleanup()`. Installed `node_modules`
// survive between runs unless a lockfile changed. A run that finds the lock
// held by another run clones into its own temp directory instead, and that
// directory is deleted in `cleanup()`.

import { promises as fs } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import {
  buildCloneUrl,
  canonicalCloneUrl,
  hostOfRepoRef,
  pathOfRepoRef,
  type CredentialScheme,
  type RepoCredential,
  type RepoRef,
} from '../../../../backend/lib/repoCredential.js';
import { parseRepoPath } from '../../../../backend/lib/repoPath.js';
import { isLocalSingleUser } from '../config.js';
import { acquireRepoCheckout } from './repoCache.js';
import { buildsAreSeparate, removeTree } from '../buildHost/index.js';
import { markWorkerCopy, unmarkWorkerCopy } from '../workerCopies.js';
import { log } from '../log.js';
import { githubHost } from '../../../../backend/lib/providerUrls.js';
import {
  checkGitHostForSsrf,
  gitHostName,
  gitHostOptions,
  insecureHttpTokenMessage,
  isBlockedHost,
  isPrivateHost,
  isSshGitHost,
  parseGitHost,
  type SsrfOptions,
} from '../../../../backend/lib/ssrfGuard.js';

// Private hosts are allowed unless the operator blocks them, and SSH hosts in
// Local mode only (see ssrfGuard.ts). The launcher passes
// STATECRAFT_BLOCK_PRIVATE_HOSTS and LOCAL_SINGLE_USER to the worker.
const SSRF_OPTS: SsrfOptions = gitHostOptions(process.env);

export interface ClonedRepo {
  repoRoot: string;
  /**
   * What happened to the repo's git submodules. `null` when the repo has none;
   * absent when no clone happened at all (a materialized folder). Callers
   * surface `skipped` in their transcript, because a thin repo is otherwise
   * indistinguishable from a repo that genuinely has no layout in it, and the
   * agent will approximate one rather than say so.
   */
  submodules?: SubmoduleResult | null;
  /**
   * True when `repoRoot` is the repository's kept checkout. Then `cleanup()`
   * releases it for the next run, and the caller must not delete or move it.
   */
  kept?: boolean;
  /**
   * Things the run log should say about how the clone went, such as a full
   * clone because the server could not serve a shallow one. Empty when there
   * is nothing to say.
   */
  notes?: string[];
  cleanup: () => Promise<void>;
}

/** What the run log says when a dumb-http server made the clone a full one. */
export const FULL_CLONE_NOTE =
  'The git server cannot send a shallow copy, so Statecraft downloaded the whole repository. This can take longer.';

const DUMB_HTTP_SHALLOW = /dumb http transport does not support shallow/i;

/**
 * Run a git command that has `--depth`. If a dumb-http server refuses a
 * shallow transfer, run it once more without `--depth` and add
 * `FULL_CLONE_NOTE` to `notes`. The retry also drops `--filter`, which a
 * dumb-http server cannot serve either. Kept, it would mark the clone as
 * partial, and git would then try to fetch missing files from a server that
 * cannot send them. Exported for tests.
 */
export async function runGitShallow(
  args: string[],
  notes: string[],
  run: (args: string[]) => Promise<string> = (a) => runGit(a, undefined),
): Promise<string> {
  try {
    return await run(args);
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    const at = args.indexOf('--depth');
    if (at < 0 || !DUMB_HTTP_SHALLOW.test(stderr)) throw err;
    if (!notes.includes(FULL_CLONE_NOTE)) notes.push(FULL_CLONE_NOTE);
    log.warn('git server cannot serve a shallow clone; retrying without --depth', {});
    const full = [...args.slice(0, at), ...args.slice(at + 2)].filter((a) => !a.startsWith('--filter='));
    // A fetch with `--filter` marks `origin` as partial before the server
    // refuses it. Left in place, the retry asks the server for each missing
    // file in turn, which took 30 seconds for a 3-file repository.
    const dir = args[0] === '-C' ? args[1] : null;
    if (dir && args.some((a) => a.startsWith('--filter='))) {
      for (const key of ['remote.origin.promisor', 'remote.origin.partialclonefilter']) {
        await run(['-C', dir, 'config', '--unset-all', key]).catch(() => undefined);
      }
    }
    return await run(full);
  }
}

export interface SubmoduleResult {
  /** Repo-relative paths successfully checked out. */
  initialized: string[];
  /** Repo-relative paths deliberately or unavoidably left empty, with why. */
  skipped: Array<{ path: string; reason: string }>;
}

export interface CloneCredential {
  accessToken: string;
  scheme: CredentialScheme;
  username?: string;
}

export type CloneErrorKind =
  | 'not_found'
  | 'forbidden'
  | 'auth_failed'
  | 'ref_not_found'
  | 'network'
  | 'blocked_host'
  | 'cancelled'
  | 'unknown';

/** What a clone stopped by a cancel throws. */
export const CLONE_CANCELLED_MESSAGE = 'The clone stopped because the run was cancelled.';

function cloneCancelled(): RepoCloneError {
  return new RepoCloneError(CLONE_CANCELLED_MESSAGE, 'cancelled');
}

function isCloneCancelled(err: unknown): boolean {
  return err instanceof RepoCloneError && err.kind === 'cancelled';
}

/**
 * The signal that stops every git process started inside `withGitAbortSignal`.
 * Carried this way so each helper that runs git does not need a parameter.
 */
const gitAbortSignal = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `fn` so that a git process it starts is stopped when `signal` aborts.
 * The git call then rejects with a `RepoCloneError` of kind `cancelled`.
 * Exported for tests.
 */
export function withGitAbortSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return signal ? gitAbortSignal.run(signal, fn) : fn();
}

/** The sign-in for git processes started inside `withGitCredential`. */
const gitCredential = new AsyncLocalStorage<Record<string, string>>();

/**
 * Run `fn` so that git can sign in with the credential in `authedUrl`. `fn`
 * gets the options to add to each git command that needs it.
 *
 * The username and token go in git's environment. A command line is readable
 * by every account on the machine, including the one that runs builds.
 */
export function withGitCredential<T>(authedUrl: string, fn: (opts: string[]) => Promise<T>): Promise<T> {
  const url = /^https?:/i.test(authedUrl) ? new URL(authedUrl) : null;
  if (!url?.password) return fn([]);
  const helper =
    '!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$STATECRAFT_GIT_USERNAME" "$STATECRAFT_GIT_PASSWORD"; }; f';
  return gitCredential.run(
    {
      STATECRAFT_GIT_USERNAME: decodeURIComponent(url.username),
      STATECRAFT_GIT_PASSWORD: decodeURIComponent(url.password),
    },
    () =>
      fn([
        // Keep the user's own helpers out of it (Local mode), so none of them
        // stores the token.
        '-c', 'credential.helper=',
        '-c', `credential.${url.protocol}//${url.host}.helper=${helper}`,
      ]),
  );
}

export class RepoCloneError extends Error {
  constructor(
    message: string,
    public readonly kind: CloneErrorKind,
    public readonly stderr?: string,
  ) {
    super(message);
    this.name = 'RepoCloneError';
  }
}

/**
 * Resolve a host to every A/AAAA address and report whether any is private.
 *
 * This is the SSRF defense that matters for this module. The string check in
 * `checkGitHostForSsrf` runs in Backend at save time and again at resolve time,
 * but a hostname string says nothing about where it points: a host that was
 * public when the credential was saved can be repointed at `169.254.169.254` or
 * a `10.x` service afterwards, and we are about to hand it to a `git` subprocess
 * on the Fly network. It fails closed, so a resolution error means do not
 * clone.
 *
 * Follows `trace/capture.ts`, which does the same for the headless-browser path.
 *
 * Exported for `scripts/check-ssrf-dns.ts`. TEST_REGISTRY S1 is the one guard
 * with no automated coverage, and a copy of these nine lines in a test would
 * keep passing after this one broke.
 *
 * Takes a bare hostname or a stored git host such as `http://localhost:3000`.
 */
export async function hostResolvesPrivate(
  host: string,
  opts: SsrfOptions = SSRF_OPTS,
): Promise<boolean> {
  const h = gitHostName(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedHost(h, opts)) return true; // literal private IP / known-internal name
  // A public literal IP needs no DNS lookup.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return false;
  try {
    const addrs = await lookup(h, { all: true });
    return addrs.length === 0 || addrs.some((a) => isBlockedHost(a.address, opts));
  } catch {
    return true; // can't resolve → refuse
  }
}

type Resolve = (hostname: string) => Promise<string[]>;
const systemResolve: Resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address);

/**
 * Why an access token must not go to this host, or null when it may. Over
 * http a token can be read on the way, so it goes only to a host whose every
 * address, resolved now, is loopback or private (`isPrivateHost`). https and
 * SSH hosts return null. A host that does not resolve is refused.
 */
export async function httpTokenRefusal(host: string, resolve: Resolve = systemResolve): Promise<string | null> {
  return (await checkHttpTokenHost(host, resolve)).refusal;
}

function blockedCloneMessage(host: string, opts: SsrfOptions): string {
  return opts.allowPrivate
    ? `Refusing to clone from ${host} — cloud metadata and link-local addresses are always blocked.`
    : `Refusing to clone from ${host} — it resolves to a private or internal address.`;
}

/**
 * `httpTokenRefusal`, plus the git options that make git connect to the
 * address that was checked (`http.curloptResolve`) and not follow a redirect
 * elsewhere (`http.followRedirects`). Without them, git would look the name up
 * again, and a name that changed in between could take the token to a public
 * or metadata address. The options are empty for https and SSH hosts. Exported
 * for tests.
 */
export async function checkHttpTokenHost(
  host: string,
  resolve: Resolve = systemResolve,
  opts: SsrfOptions = SSRF_OPTS,
): Promise<{ refusal: string | null; gitOpts: string[] }> {
  const parts = parseGitHost(host);
  if (!parts || parts.transport !== 'http') return { refusal: null, gitOpts: [] };
  const h = parts.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHost(h, opts)) {
    return { refusal: blockedCloneMessage(host, opts), gitOpts: [] };
  }
  const literal = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');
  const addresses = literal ? [h] : await resolve(h).catch(() => []);
  if (addresses.length === 0) {
    return { refusal: insecureHttpTokenMessage(parts.hostname), gitOpts: [] };
  }
  if (addresses.some((a) => isBlockedHost(a, opts))) {
    return { refusal: blockedCloneMessage(host, opts), gitOpts: [] };
  }
  if (!addresses.every((a) => isPrivateHost(a))) {
    return { refusal: insecureHttpTokenMessage(parts.hostname), gitOpts: [] };
  }
  const gitOpts = ['-c', 'http.followRedirects=false'];
  if (!literal) {
    // Every checked address, so curl can try the next one when the first
    // does not connect, as a name with an IPv6 and an IPv4 address needs.
    const list = addresses.map((a) => (a.includes(':') ? `[${a}]` : a)).join(',');
    gitOpts.push('-c', `http.curloptResolve=${h}:${parts.port || '80'}:${list}`);
  }
  return { refusal: null, gitOpts };
}

/**
 * Single-lookup DNS verification and IP pinning before spawning `git`.
 * Resolves the hostname once, blocks metadata/link-local (and private ranges
 * when `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`), enforces private-only plain HTTP
 * for tokens on those same resolved addresses, and pins `http.curloptResolve`
 * so `git` cannot be redirected via DNS rebinding between check and connect.
 */
async function verifyAndPinCloneHost(
  host: string,
  hadToken: boolean,
  opts: SsrfOptions = SSRF_OPTS,
): Promise<string[]> {
  if (isSshGitHost(host)) return [];
  const parts = parseGitHost(host);
  const h = (parts ? parts.hostname : gitHostName(host)).toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedHost(h, opts)) {
    throw new RepoCloneError(
      `Refusing to clone from ${host} — it resolves to a private or internal address.`,
      'blocked_host',
    );
  }
  const literal = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');
  let addresses: string[];
  if (literal) {
    addresses = [h];
  } else {
    try {
      addresses = await systemResolve(h);
    } catch {
      addresses = [];
    }
    if (addresses.length === 0 || addresses.some((a) => isBlockedHost(a, opts))) {
      throw new RepoCloneError(
        `Refusing to clone from ${host} — it resolves to a private or internal address.`,
        'blocked_host',
      );
    }
  }
  if (hadToken && parts?.transport === 'http') {
    const checked = await checkHttpTokenHost(host, async () => addresses, opts);
    if (checked.refusal) throw new RepoCloneError(checked.refusal, 'blocked_host');
    return checked.gitOpts;
  }
  if (!literal && parts && (parts.transport === 'https' || parts.transport === 'http')) {
    const port = parts.port || (parts.transport === 'http' ? '80' : '443');
    const list = addresses.map((a) => (a.includes(':') ? `[${a}]` : a)).join(',');
    return ['-c', `http.curloptResolve=${h}:${port}:${list}`];
  }
  return [];
}

export async function shallowCloneRepo(args: {
  /** Stored host, e.g. `github.com`, `git.acme.com:8443`, `http://localhost:3000`. */
  host: string;
  /** Repo path. May contain slashes: a GitLab nested group is `a/b/c`. */
  repoPath: string;
  ref?: string;
  /** Omit / null for an anonymous clone of a public repo. */
  credential?: CloneCredential | null;
  runId: string;
  /**
   * False for a caller that takes the directory over (moves or keeps it), so
   * it gets a clone of its own rather than the kept checkout.
   */
  useCache?: boolean;
  /**
   * Stops the clone. Git is stopped at once, the clone's folder is removed
   * unless it is a kept checkout that was already there, and the call
   * rejects with a `RepoCloneError` of kind `cancelled`.
   */
  signal?: AbortSignal;
}): Promise<ClonedRepo> {
  return withGitAbortSignal(args.signal, () => cloneRepo(args));
}

async function cloneRepo(args: Parameters<typeof shallowCloneRepo>[0]): Promise<ClonedRepo> {
  const { host, repoPath, ref, credential, runId, useCache = true, signal } = args;
  const hadToken = !!credential?.accessToken;

  // Shape checks first. Git would error opaquely otherwise, and a path that
  // fails here could smuggle traversal or shell-hostile characters into the
  // argv.
  const guard = checkGitHostForSsrf(host, SSRF_OPTS);
  if (!guard.ok) {
    throw new RepoCloneError(guard.message ?? `Refusing to clone from ${host}.`, 'blocked_host');
  }
  if (!parseRepoPath(repoPath)) {
    throw new RepoCloneError(
      `Invalid repository path: ${repoPath}. Expected group/project (nested groups are fine).`,
      'unknown',
    );
  }
  // Single DNS lookup + SSRF check + curloptResolve pinning immediately before
  // spawning git, so no second unguarded lookup can rebind to cloud metadata.
  // SSH hosts skip it (Local mode only, where names may come from ~/.ssh/config).
  const pinOpts = await verifyAndPinCloneHost(host, hadToken);

  const canonicalUrl = canonicalCloneUrl(host, repoPath);
  const authedUrl = buildCloneUrl({ host, repoPath, credential });

  // The kept clone for this repository, when no other run holds it.
  const cached = useCache ? await acquireRepoCheckout(host, repoPath).catch(() => null) : null;
  const notes: string[] = [];
  if (cached) {
    try {
      await withGitCredential(authedUrl, (authOpts) =>
        updateCachedCheckout(cached.dir, {
          cloneUrl: canonicalUrl,
          canonicalUrl,
          ref,
          tokenOpts: [...authOpts, ...pinOpts],
          notes,
        }),
      );
    } catch (err) {
      await cached.release();
      if (isCloneCancelled(err)) throw err;
      const e = err as { stderr?: string };
      throw classifyCloneError(e.stderr ?? String(err), { host, ref, hadToken });
    }
    const submodules = await initSubmodules(cached.dir);
    if (signal?.aborted) {
      await cached.release();
      throw cloneCancelled();
    }
    await markWorkerCopy(cached.dir);
    return {
      repoRoot: cached.dir,
      submodules,
      kept: true,
      notes,
      cleanup: () => {
        unmarkWorkerCopy(cached.dir);
        return cached.release();
      },
    };
  }

  // Per-run dir. Using runId guarantees no collision with a concurrent run.
  const dir = join(tmpdir(), 'journey-cache', runId);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });

  try {
    await withGitCredential(authedUrl, (authOpts) =>
      freshClone(dir, {
        cloneUrl: canonicalUrl,
        canonicalUrl,
        ref,
        tokenOpts: [...authOpts, ...pinOpts],
        notes,
      }),
    );
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true });
    if (isCloneCancelled(err)) throw err;
    const e = err as { code?: number; stderr?: string };
    const out = e.stderr ?? String(err);
    throw classifyCloneError(out, { host, ref, hadToken });
  }

  // A shallow clone leaves submodules empty, and for some repos that is where
  // the layout lives: `primefaces/sakai-vue` keeps its entire layout SCSS in
  // one, so a plain clone hands the agent a repo with no chrome. The agent then
  // approximates the layout from world knowledge, which is the failure the
  // pre-read exists to stop.
  //
  // Deliberately after the origin rewrite, so a relative submodule URL resolves
  // against the canonical URL and no credential lands in
  // `.git/modules/*/config`. Best-effort: a submodule that cannot be fetched
  // (private, ssh-only, dead URL) leaves the clone intact and the run
  // continues.
  const submodules = await initSubmodules(dir);
  if (signal?.aborted) {
    await fs.rm(dir, { recursive: true, force: true });
    throw cloneCancelled();
  }
  await markWorkerCopy(dir);

  return {
    repoRoot: dir,
    submodules,
    notes,
    cleanup: async () => {
      unmarkWorkerCopy(dir);
      await removeTree(dir);
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

interface CloneUrls {
  cloneUrl: string;
  canonicalUrl: string;
  ref?: string;
  tokenOpts: string[];
  /** Where `runGitShallow` records a full clone. */
  notes?: string[];
}

/** Clone into an empty `dir`, then point `origin` at the canonical URL. */
async function freshClone(dir: string, { cloneUrl, canonicalUrl, ref, tokenOpts, notes = [] }: CloneUrls): Promise<void> {
  // `git clone --branch X` accepts only a branch or tag name, not a commit SHA.
  // PR-review passes the PR's headSha here so the clone reflects what the PR
  // will look like post-merge, and that is a hex SHA. Detect it and use
  // `init + fetch <sha> + checkout` instead, which works for any commit the host
  // will serve (it honours `uploadpack.allowReachableSHA1InWant`, on by default
  // for github.com and gitlab.com alike).
  const refIsSha = !!ref && /^[0-9a-f]{7,40}$/i.test(ref);
  if (refIsSha) {
    await runGit(['init', '--quiet', dir], undefined);
    await runGit(['-C', dir, 'remote', 'add', 'origin', cloneUrl], undefined);
    await runGitShallow(
      ['-C', dir, ...tokenOpts, 'fetch', '--depth', '1', '--filter=blob:none', '--no-tags', 'origin', ref!],
      notes,
    );
    await runGit(['-C', dir, ...tokenOpts, 'checkout', '--quiet', 'FETCH_HEAD'], undefined);
  } else {
    const cloneArgs = [
      ...tokenOpts,
      'clone',
      '--depth', '1',
      '--filter=blob:none',
      '--no-tags',
      '--single-branch',
    ];
    if (ref) {
      cloneArgs.push('--branch', ref);
    }
    cloneArgs.push(cloneUrl, dir);
    await runGitShallow(cloneArgs, notes);
  }

  try {
    await runGit(['-C', dir, 'remote', 'set-url', 'origin', canonicalUrl], undefined);
  } catch {
    // Non-fatal. Worst case the next operation against origin needs credentials
    // we do not supply, which is fine, because we only read the local working
    // tree.
  }
}

// Lockfiles whose change means the kept `node_modules` may be wrong.
const LOCKFILE_PATHSPECS = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
].map((name) => `:(glob)**/${name}`);

/** Every tracked lockfile with its blob id, as one comparable string. */
async function lockfileIds(dir: string): Promise<string> {
  return runGit(['-C', dir, 'ls-files', '-s', '--', ...LOCKFILE_PATHSPECS], undefined);
}

/**
 * Bring a kept checkout to `ref`: fetch it, check it out, and remove anything
 * a previous run left behind. `node_modules` directories stay unless a
 * lockfile changed. Anything else that goes wrong in an existing checkout (a
 * stale lock file from a crash, a corrupt object) starts again with a fresh
 * clone.
 *
 * `tokenOpts` go on the fetch and checkout only. The checkout needs them too: in
 * a partial clone, git fetches the new tree's files from `origin` as it checks out.
 * Exported for tests.
 */
export async function updateCachedCheckout(dir: string, urls: CloneUrls): Promise<void> {
  const { cloneUrl, ref, tokenOpts, notes = [] } = urls;
  let existing = false;
  try {
    await fs.access(join(dir, '.git'));
    existing = true;
  } catch {
    // No clone yet.
  }
  if (existing) {
    try {
      const withToken = ['-C', dir, '-c', `remote.origin.url=${cloneUrl}`, ...tokenOpts];
      const before = await lockfileIds(dir);
      await runGitShallow(
        [...withToken, 'fetch', '--depth', '1', '--filter=blob:none', '--no-tags', 'origin', ref ?? 'HEAD'],
        notes,
      );
      // A cancel stops only the fetch. Stopping `checkout` or `clean` part way
      // would leave a mixed tree and a stale `.git/index.lock`, so they run to
      // the end and the caller sees the cancel at its next check.
      await gitAbortSignal.exit(async () => {
        await runGit([...withToken, 'checkout', '--quiet', '--force', '--detach', 'FETCH_HEAD'], undefined);
        // With a separate build account, packages are installed in its copy.
        const keepDeps = !buildsAreSeparate() && (await lockfileIds(dir)) === before;
        await runGit(['-C', dir, 'clean', '-ffdxq', ...(keepDeps ? ['-e', 'node_modules'] : [])], undefined);
      });
      return;
    } catch (err) {
      // A cancelled fetch leaves the kept checkout as it was.
      if (isCloneCancelled(err)) throw err;
      const stderr = (err as { stderr?: string }).stderr ?? '';
      // The host refused or the ref is missing: a fresh clone would fail the
      // same way, so report it as it is.
      if (/not found|couldn't find remote ref|authentication|40[13]|forbidden|could not resolve host/i.test(stderr)) {
        throw err;
      }
    }
  }
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  try {
    await freshClone(dir, urls);
  } catch (err) {
    // Half a clone is no use to the next run.
    if (isCloneCancelled(err)) await fs.rm(dir, { recursive: true, force: true });
    throw err;
  }
}

// A repo with hundreds of submodules would spend the run's whole clock in git.
// Twenty is well past what any app repo needs for its own chrome.
const MAX_SUBMODULES = 20;

/**
 * Check out the repo's submodules, best-effort.
 *
 * Every submodule URL is a fresh outbound target chosen by untrusted repo
 * content, so it goes through the same guard the superproject did before git
 * ever sees it. A `.gitmodules` pointing at `169.254.169.254` or a `10.x`
 * service would otherwise be an SSRF we hand-fed. Non-HTTPS URLs (ssh, git://,
 * file://) are skipped rather than guarded: we hold no key material for them,
 * so the fetch would fail anyway and the guard has nothing to check.
 *
 * Relative URLs (`../sibling.git`) are allowed unchecked, because git resolves
 * them against `origin`, which is the canonical URL this module already vetted.
 */
async function initSubmodules(dir: string): Promise<SubmoduleResult | null> {
  const out: SubmoduleResult = { initialized: [], skipped: [] };
  try {
    await fs.access(join(dir, '.gitmodules'));
  } catch {
    return null; // no submodules — say so distinctly from "all of them failed"
  }

  // Let git parse `.gitmodules` rather than hand-rolling INI: it applies the
  // same escaping rules the rest of git will, so we cannot disagree with it
  // about which path a name maps to.
  let config: string;
  try {
    config = await runGit(
      ['-C', dir, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url)$'],
      undefined,
    );
  } catch {
    return out; // malformed .gitmodules — nothing to init, not a clone failure
  }

  const entries = new Map<string, { path?: string; url?: string }>();
  for (const line of config.split('\n')) {
    const m = /^submodule\.(.+)\.(path|url)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const entry = entries.get(m[1]) ?? {};
    entry[m[2] as 'path' | 'url'] = m[3].trim();
    entries.set(m[1], entry);
  }

  const allowed: string[] = [];
  for (const [name, entry] of entries) {
    const rel = entry.path ?? name;
    if (allowed.length >= MAX_SUBMODULES) {
      out.skipped.push({ path: rel, reason: `more than ${MAX_SUBMODULES} submodules` });
      continue;
    }
    const reason = await submoduleSkipReason(rel, entry.url ?? '');
    if (reason) out.skipped.push({ path: rel, reason });
    else allowed.push(rel);
  }

  // One `git submodule update` per path, so one unfetchable submodule does not
  // take the others down with it.
  for (const rel of allowed) {
    try {
      await runGit(['-C', dir, 'submodule', 'update', '--init', '--depth', '1', '--', rel], undefined);
      out.initialized.push(rel);
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      out.skipped.push({
        path: rel,
        reason: /authentication|could not read|permission|denied|403|401/i.test(stderr)
          ? 'needs credentials we do not hold'
          : 'fetch failed',
      });
    }
  }
  return out;
}

/** Null ⇒ safe to init. A string ⇒ the reason it was left empty. */
async function submoduleSkipReason(relPath: string, url: string): Promise<string | null> {
  if (relPath.startsWith('/') || relPath.split('/').includes('..')) {
    return 'submodule path escapes the repo';
  }
  if (!url) return 'no url in .gitmodules';
  if (url.startsWith('./') || url.startsWith('../')) return null; // resolves against vetted origin

  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return `${parsed.protocol.replace(':', '')} submodules are not supported`;
    }
    host = parsed.hostname;
  } catch {
    // `git@host:path` and other scp-style URLs land here. We hold no keys.
    return 'non-HTTPS submodule url';
  }

  const guard = checkGitHostForSsrf(host, SSRF_OPTS);
  if (!guard.ok) return `blocked host ${host}`;
  if (await hostResolvesPrivate(host)) return `${host} resolves to a private address`;
  return null;
}

/**
 * The two adapters every call site needs, so none of them re-derives host or
 * path by hand.
 *
 * `cloneTargetFor` turns a stored `repoSource` into `{ host, repoPath }`,
 * returning null for the arms that are not cloned at all (folder / local, which
 * come over the #223 relay). `credentialFrom` narrows what
 * `getRepoCredentialForRun` returned down to what a clone needs, dropping a
 * blocked credential to `null`. That is deliberate: a public repo then clones
 * anonymously, and a private one fails with the classified message.
 */
export function cloneTargetFor(
  source: RepoRef | null | undefined,
): { host: string; repoPath: string } | null {
  if (!source) return null;
  const host = hostOfRepoRef(source);
  const repoPath = pathOfRepoRef(source);
  if (!host || !repoPath) return null;
  return { host, repoPath };
}

export function credentialFrom(result: RepoCredential | null | undefined): CloneCredential | null {
  if (!result || result.requiresReconnect || !result.accessToken) return null;
  return {
    accessToken: result.accessToken,
    scheme: result.scheme,
    username: result.username,
  };
}

// Where a user goes to fix a credential problem, per host. Telling someone
// cloning from their company GitLab to connect GitHub only misleads them. For
// GitHub it names the page rather than the App, because a server with no App
// configured offers only a personal access token there.
function remedyFor(host: string): string {
  return host === githubHost()
    ? 'connect GitHub under Account → Integrations → GitHub access'
    : `check your ${host} credential under Account → Integrations`;
}

export function classifyCloneError(
  stderr: string,
  opts: { host: string; ref?: string; hadToken?: boolean },
): RepoCloneError {
  const { host, ref, hadToken = true } = opts;
  const s = stderr.toLowerCase();
  if (s.includes('repository not found') || s.includes('not found') || s.includes('404')) {
    // An anonymous clone 404s for both nonexistent and private repos (hosts
    // hide private repos from anonymous reads), so steer toward credentials
    // rather than implying the name is wrong.
    return new RepoCloneError(
      hadToken
        ? `Repository not found on ${host}. Check the path and that your credential has access to it.`
        : `Couldn't clone this repository from ${host} anonymously. If it's private, ${remedyFor(host)}, then retry. If it's public, double-check the path.`,
      'not_found',
      stderr,
    );
  }
  if (s.includes('authentication failed') || s.includes('401') || s.includes('bad credentials')) {
    return new RepoCloneError(
      `${host} rejected the credential. It may have been revoked or expired mid-clone — ${remedyFor(host)}, then retry.`,
      'auth_failed',
      stderr,
    );
  }
  if (s.includes('403') || s.includes('forbidden')) {
    return new RepoCloneError(
      `${host} denied access to this repository. The connected account may lack permission.`,
      'forbidden',
      stderr,
    );
  }
  if (ref && (s.includes('remote branch') || s.includes("couldn't find remote ref"))) {
    return new RepoCloneError(`Branch or ref "${ref}" not found in the repository.`, 'ref_not_found', stderr);
  }
  if (s.includes('could not resolve host') || s.includes('network')) {
    return new RepoCloneError(`Network error reaching ${host}.`, 'network', stderr);
  }
  return new RepoCloneError(`git clone failed: ${stderr.slice(0, 500)}`, 'unknown', stderr);
}

// Local mode only: what git needs to use the user's own credentials, their
// SSH agent, git config and credential helpers. A team server never passes
// these, because repository install scripts run there and must not see the
// server's secrets (see `childEnv.ts`).
const LOCAL_GIT_ENV = [
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'XDG_CONFIG_HOME',
] as const;

/** The environment git runs with. Exported for tests. */
export function gitEnv(env: NodeJS.ProcessEnv = process.env, local = isLocalSingleUser()): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    // Disable any interactive credential prompts; if our embedded token
    // does not work, fail fast with an error instead of hanging on a
    // helper.
    GIT_TERMINAL_PROMPT: '0',
  };
  if (local) {
    for (const k of LOCAL_GIT_ENV) {
      if (env[k] !== undefined) out[k] = env[k];
    }
  } else {
    // Git runs programs its config names. Nothing on a team server should
    // write one to the worker's home folder, and git does not read it there.
    out.GIT_CONFIG_GLOBAL = '/dev/null';
  }
  return out;
}

function runGit(args: string[], cwd: string | undefined): Promise<string> {
  const signal = gitAbortSignal.getStore();
  if (signal?.aborted) return Promise.reject(cloneCancelled());
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      // Stops git when the run is cancelled. Node sends SIGTERM, and git
      // stops the helpers it started for the transfer.
      signal,
      // Do not leak the worker's outer env to git: PATH and HOME, plus the
      // user's own git credentials in Local mode.
      env: { ...gitEnv(), ...gitCredential.getStore() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => { stdout += b.toString(); });
    child.stderr.on('data', (b) => { stderr += b.toString(); });
    child.on('error', (err) => {
      if (signal?.aborted) reject(cloneCancelled());
      else reject(Object.assign(err, { stderr }));
    });
    child.on('close', (code) => {
      if (signal?.aborted) reject(cloneCancelled());
      else if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`git exited ${code}`), { code, stderr }));
    });
  });
}
