// Kept clones: one checkout per repository, reused between runs.
//
// A fresh clone per run threw away the checkout and its installed
// `node_modules` every time, so every run on the same repository paid for the
// clone and the install again. Instead, each repository gets one directory
// under `<worker cache dir>/repos/`, named from its normalised URL:
//
//   <key>/checkout/   the git work tree a run reads and builds in
//   <key>/lock        held by the one run using the checkout
//   <key>/meta.json   the URL and when a run last used it
//
// Only one run uses a checkout at a time. A run that finds the lock held does
// not wait: `acquireRepoCheckout` returns null and the caller clones into its
// own temp directory, as every run did before.
//
// Limits: a checkout unused for 14 days is removed, and at most 10 are kept
// (the least recently used go first). Both are checked each time a checkout is
// taken. A checkout in use is never removed.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../buildHost/index.js';
import { workerCacheDir } from '../config.js';
import { gitHostBaseUrl } from '../../../../backend/lib/ssrfGuard.js';

export const REPO_CACHE_MAX_REPOS = 10;
export const REPO_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** A lock older than this is treated as left behind by a crashed run. */
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;

/**
 * The repository URL in one canonical form: lower-case host and path, no
 * trailing `.git` or slashes. Two spellings of one repository share a clone.
 */
export function normaliseRepoUrl(host: string, repoPath: string): string {
  const p = repoPath
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return `${gitHostBaseUrl(host.trim().toLowerCase())}/${p}`;
}

/** Directory name for a repository: readable, and unique through a hash. */
export function repoCacheKey(host: string, repoPath: string): string {
  const url = normaliseRepoUrl(host, repoPath);
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 16);
  const readable = url
    .replace(/^https:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(-60);
  return `${readable}-${hash}`;
}

interface LockBody {
  pid: number;
  host: string;
  at: number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function lockIsStale(lockPath: string, now: number): Promise<boolean> {
  let body: LockBody;
  try {
    body = JSON.parse(await fs.readFile(lockPath, 'utf8')) as LockBody;
  } catch {
    // Unreadable or half-written. Judge it by its age.
    const stat = await fs.stat(lockPath).catch(() => null);
    return !stat || now - stat.mtimeMs > LOCK_STALE_MS;
  }
  if (now - body.at > LOCK_STALE_MS) return true;
  return body.host === os.hostname() && !processAlive(body.pid);
}

/**
 * Take the lock in `dir`, or return null if another run holds it. A lock left
 * by a process that no longer exists on this host, or older than 6 hours, is
 * taken over. Returns the function that releases it.
 */
export async function acquireDirLock(dir: string, now = Date.now()): Promise<(() => Promise<void>) | null> {
  await fs.mkdir(dir, { recursive: true });
  const lockPath = path.join(dir, 'lock');
  const body: LockBody = { pid: process.pid, host: os.hostname(), at: now };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify(body));
      await handle.close();
      return async () => {
        await fs.rm(lockPath, { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (attempt > 0 || !(await lockIsStale(lockPath, now))) return null;
      await fs.rm(lockPath, { force: true });
    }
  }
  return null;
}

async function lastUsed(entryDir: string): Promise<number> {
  try {
    const meta = JSON.parse(await fs.readFile(path.join(entryDir, 'meta.json'), 'utf8')) as {
      lastUsedAt?: number;
    };
    if (typeof meta.lastUsedAt === 'number') return meta.lastUsedAt;
  } catch {
    // No metadata yet.
  }
  const stat = await fs.stat(entryDir).catch(() => null);
  return stat?.mtimeMs ?? 0;
}

/**
 * Remove checkouts unused for longer than `maxAgeMs`, then the least recently
 * used beyond `maxRepos`. `keep` is never removed, and neither is a checkout
 * whose lock another run holds. Returns the names removed.
 */
export async function evictRepoCache(
  base: string,
  opts: { now?: number; maxRepos?: number; maxAgeMs?: number; keep?: string } = {},
): Promise<string[]> {
  const now = opts.now ?? Date.now();
  const maxRepos = opts.maxRepos ?? REPO_CACHE_MAX_REPOS;
  const maxAgeMs = opts.maxAgeMs ?? REPO_CACHE_MAX_AGE_MS;
  let names: string[];
  try {
    names = await fs.readdir(base);
  } catch {
    return [];
  }
  const entries = await Promise.all(
    names.map(async (name) => ({ name, used: await lastUsed(path.join(base, name)) })),
  );
  // Newest first; `keep` counts towards the limit as the newest.
  entries.sort((a, b) => (a.name === opts.keep ? -1 : b.name === opts.keep ? 1 : b.used - a.used));
  const removed: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const { name, used } = entries[i];
    if (name === opts.keep) continue;
    if (i < maxRepos && now - used <= maxAgeMs) continue;
    const dir = path.join(base, name);
    const release = await acquireDirLock(dir, now);
    if (!release) continue; // in use
    await removeTree(path.join(dir, 'checkout'));
    await fs.rm(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export interface RepoCheckout {
  /** The git work tree. It may be empty, when nothing has been cloned yet. */
  dir: string;
  /**
   * Record the use and release the lock. `discard` removes the checkout, for a
   * run whose clone failed part way.
   */
  release: (opts?: { discard?: boolean }) => Promise<void>;
}

/**
 * Take the kept checkout for a repository, or return null when another run is
 * using it. Also applies the cache limits.
 */
export async function acquireRepoCheckout(
  host: string,
  repoPath: string,
  base = path.join(workerCacheDir(), 'repos'),
): Promise<RepoCheckout | null> {
  const key = repoCacheKey(host, repoPath);
  const entryDir = path.join(base, key);
  const unlock = await acquireDirLock(entryDir);
  if (!unlock) return null;
  try {
    await evictRepoCache(base, { keep: key });
  } catch {
    // Housekeeping only.
  }
  const dir = path.join(entryDir, 'checkout');
  await fs.mkdir(dir, { recursive: true });
  let released = false;
  return {
    dir,
    release: async (opts = {}) => {
      if (released) return;
      released = true;
      try {
        if (opts.discard) {
          await fs.rm(dir, { recursive: true, force: true });
        } else {
          await fs.writeFile(
            path.join(entryDir, 'meta.json'),
            JSON.stringify({ url: normaliseRepoUrl(host, repoPath), lastUsedAt: Date.now() }),
          );
        }
      } finally {
        await unlock();
      }
    },
  };
}
