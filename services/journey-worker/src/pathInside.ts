// Joining a path from a repository's own config, such as `install.installCwd`
// or a manifest path, to a folder Statecraft controls. The config is written
// by the repository, so `..`, an absolute path or a symbolic link could point
// the join outside the folder. Every such join goes through `resolveInside`.

import fs from 'node:fs';
import path from 'node:path';

/**
 * The real path of `p`. When `p` does not exist yet, the real path of its
 * nearest folder that does, with the rest added back. A link anywhere on the
 * path is followed, so a folder that will be created under a linked parent is
 * matched against where the link leads.
 */
function realPathOfNearest(p: string): string {
  const missing: string[] = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch {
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
  const realRoot = realPathOfNearest(root);
  const real = realPathOfNearest(joined);
  if (real === realRoot || real.startsWith(realRoot + path.sep)) return joined;
  return null;
}
