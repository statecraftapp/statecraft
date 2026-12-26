// Host-agnostic shallow git cloner (`https`/`http`, plus `ssh` in Local mode).
// Credentials are resolved in Backend (`backend/lib/gitCredential.ts`) and URLs
// are built via shared `buildCloneUrl`; `origin.url` is overwritten after fetch
// so tokens never persist in `.git/config`.
//
// Uses `--depth 1 --filter=blob:none --no-tags` with automatic full-clone
// fallback for dumb-http servers and best-effort submodule init. Checkouts are
// reused via per-repo locks (`repoCache.ts`), falling back to an ephemeral temp
// dir when a cached checkout is locked by another run.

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

// Private hosts are allowed unless blocked via STATECRAFT_BLOCK_PRIVATE_HOSTS;
// SSH hosts are allowed in Local mode only (see ssrfGuard.ts).
const SSRF_OPTS: SsrfOptions = gitHostOptions(process.env);

export interface ClonedRepo {
  repoRoot: string;
  /** Submodule init results (`null` when the repo has no `.gitmodules`, undefined for non-clone sources). */
  submodules?: SubmoduleResult | null;
  /** True when `repoRoot` is a cached checkout; `cleanup()` releases the lock instead of deleting it. */
  kept?: boolean;
  /** Non-fatal clone notes to surface in the run log (e.g. dumb-http full-clone fallback). */
  notes?: string[];
  cleanup: () => Promise<void>;
}

export const FULL_CLONE_NOTE =
  'The git server cannot send a shallow copy, so Statecraft downloaded the whole repository. This can take longer.';

const DUMB_HTTP_SHALLOW = /dumb http transport does not support shallow/i;

/**
 * Run a shallow git command (`--depth`). On dumb-http servers that reject
 * shallow fetches, retry without `--depth` or `--filter=` and append
 * `FULL_CLONE_NOTE` to `notes`. Exported for tests.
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
    // Clear partial-clone config left by the failed --filter fetch so the retry
    // does not lazily request objects one by one.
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
  /** Repo-relative paths left empty, with reason. */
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

export const CLONE_CANCELLED_MESSAGE = 'The clone stopped because the run was cancelled.';

function cloneCancelled(): RepoCloneError {
  return new RepoCloneError(CLONE_CANCELLED_MESSAGE, 'cancelled');
}

function isCloneCancelled(err: unknown): boolean {
  return err instanceof RepoCloneError && err.kind === 'cancelled';
}

/** AbortSignal propagated to git subprocesses started inside `withGitAbortSignal`. */
const gitAbortSignal = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` with `signal` wired to abort spawned git processes (rejecting with kind `'cancelled'`). Exported for tests. */
export function withGitAbortSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return signal ? gitAbortSignal.run(signal, fn) : fn();
}

const gitCredential = new AsyncLocalStorage<Record<string, string>>();

/**
 * Supply HTTP credentials via git's environment and a one-shot credential
 * helper so tokens never appear in process argv.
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
        // Reset credential.helper so user helpers in Local mode do not store the token.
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
 * Resolve a hostname or git host URL and return true if any A/AAAA record is
 * blocked (or DNS fails). Fails closed; exported for `scripts/check-ssrf-dns.ts`.
 */
export async function hostResolvesPrivate(
  host: string,
  opts: SsrfOptions = SSRF_OPTS,
): Promise<boolean> {
  const h = gitHostName(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedHost(h, opts)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return false;
  try {
    const addrs = await lookup(h, { all: true });
    return addrs.length === 0 || addrs.some((a) => isBlockedHost(a.address, opts));
  } catch {
    return true;
  }
}

type Resolve = (hostname: string) => Promise<string[]>;
const systemResolve: Resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address);

/**
 * Return a refusal reason if an access token must not be sent to `host`, or
 * null if allowed. Plain HTTP tokens are only allowed for loopback/private IPs.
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
 * Check plain-HTTP token safety and return git options (`http.curloptResolve`,
 * `http.followRedirects=false`) pinning git to the verified IPs. Empty for
 * HTTPS and SSH hosts. Exported for tests.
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
    // Pass all checked addresses so curl can fall back between IPv6 and IPv4.
    const list = addresses.map((a) => (a.includes(':') ? `[${a}]` : a)).join(',');
    gitOpts.push('-c', `http.curloptResolve=${h}:${parts.port || '80'}:${list}`);
  }
  return { refusal: null, gitOpts };
}

/**
 * Single-lookup DNS verification and IP pinning before spawning `git`.
 * Checks SSRF and plain-HTTP token rules on the same resolved addresses, then
 * pins `http.curloptResolve` to prevent DNS rebinding.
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
  /** Repo path (may include nested GitLab groups, e.g. `a/b/c`). */
  repoPath: string;
  ref?: string;
  /** Omit or pass null for an anonymous clone of a public repo. */
  credential?: CloneCredential | null;
  runId: string;
  /** Pass false if the caller will move or keep the directory. */
  useCache?: boolean;
  /** Aborts git immediately and rejects with `RepoCloneError('cancelled')`. */
  signal?: AbortSignal;
}): Promise<ClonedRepo> {
  return withGitAbortSignal(args.signal, () => cloneRepo(args));
}

async function cloneRepo(args: Parameters<typeof shallowCloneRepo>[0]): Promise<ClonedRepo> {
  const { host, repoPath, ref, credential, runId, useCache = true, signal } = args;
  const hadToken = !!credential?.accessToken;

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
  // Pin resolved IPs before spawning git; SSH hosts skip this (Local mode only).
  const pinOpts = await verifyAndPinCloneHost(host, hadToken);

  const canonicalUrl = canonicalCloneUrl(host, repoPath);
  const authedUrl = buildCloneUrl({ host, repoPath, credential });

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

  // Init submodules after rewriting origin so relative URLs resolve against the
  // canonical URL and no credentials land in .git/modules/*/config. Best-effort.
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
  notes?: string[];
}

/** Clone into an empty `dir`, then reset `origin` to the canonical URL. */
async function freshClone(dir: string, { cloneUrl, canonicalUrl, ref, tokenOpts, notes = [] }: CloneUrls): Promise<void> {
  // `git clone --branch` only accepts branches/tags, not commit SHAs (used by
  // PR-review headSha). Fetch the SHA directly via init + fetch + checkout.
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
    // Non-fatal: we only read the local working tree after clone.
  }
}

// Lockfiles whose change invalidates cached `node_modules`.
const LOCKFILE_PATHSPECS = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
].map((name) => `:(glob)**/${name}`);

async function lockfileIds(dir: string): Promise<string> {
  return runGit(['-C', dir, 'ls-files', '-s', '--', ...LOCKFILE_PATHSPECS], undefined);
}

/**
 * Update a cached checkout to `ref`, keeping `node_modules` unless a lockfile
 * changed. Falls back to a fresh clone on local repo corruption. `tokenOpts`
 * are passed to checkout as well because partial clones fetch blobs on checkout.
 * Exported for tests.
 */
export async function updateCachedCheckout(dir: string, urls: CloneUrls): Promise<void> {
  const { cloneUrl, ref, tokenOpts, notes = [] } = urls;
  let existing = false;
  try {
    await fs.access(join(dir, '.git'));
    existing = true;
  } catch {
    // no clone yet
  }
  if (existing) {
    try {
      const withToken = ['-C', dir, '-c', `remote.origin.url=${cloneUrl}`, ...tokenOpts];
      const before = await lockfileIds(dir);
      await runGitShallow(
        [...withToken, 'fetch', '--depth', '1', '--filter=blob:none', '--no-tags', 'origin', ref ?? 'HEAD'],
        notes,
      );
      // Let checkout/clean finish on cancel to avoid leaving a corrupt index lock.
      await gitAbortSignal.exit(async () => {
        await runGit([...withToken, 'checkout', '--quiet', '--force', '--detach', 'FETCH_HEAD'], undefined);
        // Separate build account installs dependencies in its own copy.
        const keepDeps = !buildsAreSeparate() && (await lockfileIds(dir)) === before;
        await runGit(['-C', dir, 'clean', '-ffdxq', ...(keepDeps ? ['-e', 'node_modules'] : [])], undefined);
      });
      return;
    } catch (err) {
      if (isCloneCancelled(err)) throw err;
      const stderr = (err as { stderr?: string }).stderr ?? '';
      // Auth/host/ref errors would fail identically on a fresh clone; rethrow.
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
    if (isCloneCancelled(err)) await fs.rm(dir, { recursive: true, force: true });
    throw err;
  }
}

// Cap submodule initialization to bound clone time.
const MAX_SUBMODULES = 20;

/**
 * Best-effort submodule initialization. Absolute HTTP(S) URLs go through the
 * same SSRF/DNS checks as the superproject; relative URLs resolve against the
 * vetted origin; non-HTTP(S) URLs are skipped.
 */
async function initSubmodules(dir: string): Promise<SubmoduleResult | null> {
  const out: SubmoduleResult = { initialized: [], skipped: [] };
  try {
    await fs.access(join(dir, '.gitmodules'));
  } catch {
    return null;
  }

  // Parse .gitmodules via git config to match git's own escaping rules.
  let config: string;
  try {
    config = await runGit(
      ['-C', dir, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url)$'],
      undefined,
    );
  } catch {
    return out;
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

  // Update one submodule at a time so one failure does not block others.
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

/** Returns null if safe to init, or the skip reason. */
async function submoduleSkipReason(relPath: string, url: string): Promise<string | null> {
  if (relPath.startsWith('/') || relPath.split('/').includes('..')) {
    return 'submodule path escapes the repo';
  }
  if (!url) return 'no url in .gitmodules';
  if (url.startsWith('./') || url.startsWith('../')) return null;

  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return `${parsed.protocol.replace(':', '')} submodules are not supported`;
    }
    host = parsed.hostname;
  } catch {
    // scp-style URLs (e.g. git@host:path)
    return 'non-HTTPS submodule url';
  }

  const guard = checkGitHostForSsrf(host, SSRF_OPTS);
  if (!guard.ok) return `blocked host ${host}`;
  if (await hostResolvesPrivate(host)) return `${host} resolves to a private address`;
  return null;
}

/** Extract `{ host, repoPath }` from a `RepoRef`, or null for non-git sources. */
export function cloneTargetFor(
  source: RepoRef | null | undefined,
): { host: string; repoPath: string } | null {
  if (!source) return null;
  const host = hostOfRepoRef(source);
  const repoPath = pathOfRepoRef(source);
  if (!host || !repoPath) return null;
  return { host, repoPath };
}

/** Narrow a `RepoCredential` to clone credentials, dropping unusable tokens to null. */
export function credentialFrom(result: RepoCredential | null | undefined): CloneCredential | null {
  if (!result || result.requiresReconnect || !result.accessToken) return null;
  return {
    accessToken: result.accessToken,
    scheme: result.scheme,
    username: result.username,
  };
}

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
    // Hosts return 404 for private repos on anonymous reads, so mention credentials.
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

// Local mode only: git env vars for the user's SSH agent and config (never
// passed on team servers; see childEnv.ts).
const LOCAL_GIT_ENV = [
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'XDG_CONFIG_HOME',
] as const;

/** Build the sanitized environment for git subprocesses. Exported for tests. */
export function gitEnv(env: NodeJS.ProcessEnv = process.env, local = isLocalSingleUser()): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    // Fail fast instead of hanging on interactive credential prompts.
    GIT_TERMINAL_PROMPT: '0',
  };
  if (local) {
    for (const k of LOCAL_GIT_ENV) {
      if (env[k] !== undefined) out[k] = env[k];
    }
  } else {
    // Prevent git on team servers from reading a global config in HOME.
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
      signal,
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
