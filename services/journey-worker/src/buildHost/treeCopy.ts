// Keep a copy of a source tree for the build runner to build in.
//
// The worker lists the files in its checkout and the runner says which ones it
// needs. Nothing is shared on disk, so a build cannot change the worker's
// checkout. That matters because the worker runs git there, and git runs
// programs named in a repository's own config.

import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { TreeEntry } from './protocol.js';

// Lockfiles whose change means the installed packages may be wrong.
export const LOCKFILE_NAMES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

/** Copied times are exact to the microsecond at best. */
const MTIME_TOLERANCE_MS = 2;

/** List every file, folder and link under `root`, parents before children. */
export async function listTree(root: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    const names = (await fs.readdir(path.join(root, rel))).sort();
    for (const name of names) {
      const childRel = rel ? `${rel}/${name}` : name;
      const full = path.join(root, childRel);
      const stat = await fs.lstat(full, { bigint: true });
      const base = {
        path: childRel,
        size: Number(stat.size),
        mtimeNs: String(stat.mtimeNs),
        executable: (stat.mode & 0o100n) !== 0n,
      };
      if (stat.isSymbolicLink()) out.push({ ...base, kind: 'link', target: await fs.readlink(full) });
      else if (stat.isDirectory()) {
        out.push({ ...base, kind: 'dir' });
        await walk(childRel);
      } else if (stat.isFile()) out.push({ ...base, kind: 'file' });
    }
  };
  await walk('');
  return out;
}

function sameSource(a: TreeEntry | undefined, b: TreeEntry): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (b.kind === 'dir') return true;
  if (b.kind === 'link') return a.target === b.target;
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.executable === b.executable;
}

async function matchesDisk(full: string, entry: TreeEntry): Promise<boolean> {
  const stat = await fs.lstat(full).catch(() => null);
  if (!stat) return false;
  if (entry.kind === 'dir') return stat.isDirectory();
  if (entry.kind === 'link') return stat.isSymbolicLink() && (await fs.readlink(full)) === entry.target;
  return (
    stat.isFile() &&
    stat.size === entry.size &&
    Math.abs(stat.mtimeMs - Number(BigInt(entry.mtimeNs) / 1000n) / 1000) <= MTIME_TOLERANCE_MS &&
    ((stat.mode & 0o100) !== 0) === entry.executable
  );
}

function lockfilesOf(entries: TreeEntry[]): string {
  return JSON.stringify(
    entries
      .filter((e) => e.kind === 'file' && LOCKFILE_NAMES.includes(path.posix.basename(e.path)))
      .map((e) => [e.path, e.size, e.mtimeNs]),
  );
}

function assertInside(entry: TreeEntry): void {
  const normal = path.posix.normalize(entry.path);
  if (normal !== entry.path || normal === '..' || normal.startsWith('../') || path.posix.isAbsolute(normal)) {
    throw new Error(`Not a path inside the repository: ${entry.path}`);
  }
}

/** Remove everything under `root` that is not in `keep`. */
async function removeExtras(root: string, keep: Set<string>, keepPackages: boolean): Promise<void> {
  const walk = async (rel: string): Promise<void> => {
    for (const dirent of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
      if (keepPackages && dirent.name === 'node_modules' && !keep.has(childRel)) continue;
      if (!keep.has(childRel)) {
        await fs.rm(path.join(root, childRel), { recursive: true, force: true });
      } else if (dirent.isDirectory()) {
        await walk(childRel);
      }
    }
  };
  await walk('');
}

export interface CopyPlan {
  root: string;
  /** Positions in `entries` of the files to send, in order. */
  need: number[];
  /** Write one needed file from its bytes. */
  write(index: number, chunks: AsyncIterable<Buffer>): Promise<void>;
  /** Record the copy as complete. */
  finish(): Promise<void>;
}

/**
 * Bring the copy in `dir` up to date with `entries`, apart from the file
 * contents, which the caller then passes to `write`.
 *
 * A reset compares against what is on disk, so files an earlier build changed
 * go back to the source and files it made are removed. Installed packages stay
 * unless a lockfile changed. Otherwise only what changed in the source since
 * the last copy is updated, so a build keeps the work of the one before it.
 */
export async function planCopy(dir: string, name: string, entries: TreeEntry[], reset: boolean): Promise<CopyPlan> {
  entries.forEach(assertInside);
  const root = path.join(dir, name);
  const recordFile = path.join(dir, 'entries.json');
  let previous: TreeEntry[] | null = null;
  try {
    previous = JSON.parse(await fs.readFile(recordFile, 'utf8')) as TreeEntry[];
  } catch {
    // No complete copy yet.
  }
  // Removed until the copy is complete, so a copy that stops part way is
  // rebuilt from the disk next time.
  await fs.rm(recordFile, { force: true });
  await fs.mkdir(root, { recursive: true });

  const fromDisk = reset || previous === null;
  const before = new Map((previous ?? []).map((e) => [e.path, e]));
  const keep = new Set(entries.map((e) => e.path));
  if (fromDisk) {
    const keepPackages = previous !== null && lockfilesOf(previous) === lockfilesOf(entries);
    await removeExtras(root, keep, keepPackages);
  } else {
    for (const old of previous!) {
      if (!keep.has(old.path)) await fs.rm(path.join(root, old.path), { recursive: true, force: true });
    }
  }

  const need: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const full = path.join(root, entry.path);
    const current = fromDisk
      ? await matchesDisk(full, entry)
      : sameSource(before.get(entry.path), entry) && (await fs.lstat(full).then(() => true, () => false));
    if (current) continue;
    if (entry.kind === 'file') {
      need.push(i);
      continue;
    }
    const stat = await fs.lstat(full).catch(() => null);
    if (entry.kind === 'dir' && stat?.isDirectory()) continue;
    if (stat) await fs.rm(full, { recursive: true, force: true });
    if (entry.kind === 'dir') await fs.mkdir(full, { recursive: true });
    else {
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.symlink(entry.target!, full);
    }
  }

  return {
    root,
    need,
    async write(index, chunks) {
      const entry = entries[index];
      const full = path.join(root, entry.path);
      await fs.rm(full, { recursive: true, force: true });
      await fs.mkdir(path.dirname(full), { recursive: true });
      const handle = await fs.open(
        full,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        entry.executable ? 0o755 : 0o644,
      );
      try {
        for await (const chunk of chunks) await handle.writeFile(chunk);
        const seconds = Number(BigInt(entry.mtimeNs) / 1000n) / 1e6;
        await handle.utimes(seconds, seconds);
      } finally {
        await handle.close();
      }
    },
    async finish() {
      await fs.writeFile(recordFile, JSON.stringify(entries));
    },
  };
}
