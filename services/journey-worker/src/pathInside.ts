// Joining a path from a repository's own config, such as `install.installCwd`
// or a manifest path, to a folder Statecraft controls. The config is written
// by the repository, so `..`, an absolute path or a symbolic link could point
// the join outside the folder. Every such join goes through `resolveInside`.
//
// The files in a repository are the repository's too, and any of them can be a
// link to a file only the worker can read. Every read or write of a file by
// its name in a repository goes through the functions below it.

import fs, { constants } from 'node:fs';
import path from 'node:path';

/** As many links in one path as Linux follows. */
const MAX_LINKS = 40;

/**
 * The real path of `p`. When `p` does not exist yet, the real path of its
 * nearest folder that does, with the rest added back. A link anywhere on the
 * path is followed, even one to something that does not exist, so a file that
 * will be created is matched against where it will land.
 */
function realPathOfNearest(p: string): string {
  const missing: string[] = [];
  let current = path.resolve(p);
  let links = 0;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch {
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        links += 1;
        if (links > MAX_LINKS) throw new Error(`Too many links in ${p}`);
        current = path.resolve(realPathOfNearest(path.dirname(current)), fs.readlinkSync(current));
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing.reverse());
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * `rel` joined to `root`, or null when `rel` is absolute or leads outside
 * `root`, through `..` or through a symbolic link. Returns `root` itself for
 * an empty `rel` or `.`. The returned path is the joined path, not the real
 * one, so it reads the way the config wrote it.
 */
export function resolveInside(root: string, rel: string): string | null {
  const trimmed = rel.trim();
  if (trimmed === '' || trimmed === '.') return path.resolve(root);
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) return null;
  const joined = path.resolve(root, trimmed);
  let realRoot: string;
  let real: string;
  try {
    realRoot = realPathOfNearest(root);
    real = realPathOfNearest(joined);
  } catch {
    return null;
  }
  if (real === realRoot || real.startsWith(realRoot + path.sep)) return joined;
  return null;
}

/** `rel` joined to `root`. Throws when `..` or an absolute path leads outside. Does not look at links. */
export function safeResolve(root: string, rel: string): string {
  const resolved = path.resolve(root, rel);
  if (!resolved.startsWith(root + path.sep) && resolved !== root) {
    throw new Error(`path escapes repo root: ${rel}`);
  }
  return resolved;
}

/**
 * The path to open for `rel` in the repository at `root`. Throws when it leads
 * outside, or through a link into the `.git` folder, whose config names
 * programs git runs.
 */
function pathToOpen(root: string, rel: string): string {
  const abs = resolveInside(root, path.relative(root, safeResolve(root, rel)));
  if (abs === null) throw new Error(`path leads outside the repository: ${rel}`);
  const inGit = (p: string, from: string) => path.relative(from, p).split(path.sep).includes('.git');
  if (inGit(realPathOfNearest(abs), realPathOfNearest(root)) && !inGit(abs, root)) {
    throw new Error(`path leads into .git: ${rel}`);
  }
  return abs;
}

/** The path of an existing file in the repository at `root`, with links followed and checked. */
export function existingFileInside(root: string, rel: string): string {
  return fs.realpathSync(pathToOpen(root, rel));
}

/** Read a text file of the repository at `root`. */
export async function readInside(root: string, rel: string): Promise<string> {
  return fs.promises.readFile(existingFileInside(root, rel), 'utf8');
}

/** Create or overwrite a file of the repository at `root`. Refuses to write through a link. */
export async function writeInside(root: string, rel: string, data: string | Uint8Array): Promise<void> {
  const abs = pathToOpen(root, rel);
  const existing = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`a link or folder already has this name: ${rel}`);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  await fs.promises.writeFile(abs, data, { flag: flags as unknown as string });
}

/** Remove a file or link of the repository at `root`. A link is removed, not what it points to. */
export async function removeInside(root: string, rel: string): Promise<void> {
  const abs = safeResolve(root, rel);
  pathToOpen(root, path.relative(root, path.dirname(abs)) || '.');
  await fs.promises.rm(abs, { force: true });
}
