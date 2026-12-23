// The folders this worker made: repository clones and copies of a user's
// folder. Code that writes freely into a tree, such as export verify's package
// install, checks a folder is one of these first. Being under the system temp
// folder is not enough, because a user's own folder can be under /tmp too.
//
// The list is kept in memory rather than as a file in the tree, so it never
// shows up as a changed file in a pull request or a write-back.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resetTree } from './buildHost/index.js';

/** Real path of each folder, keyed by the path the worker made it at. */
const made = new Map<string, string>();

async function realOrResolved(dir: string): Promise<string> {
  return fs.realpath(dir).catch(() => path.resolve(dir));
}

/**
 * Record `dir` as a clone or copy this worker made. The next build in it starts
 * from the source files, without what earlier runs' builds left.
 */
export async function markWorkerCopy(dir: string): Promise<void> {
  resetTree(dir);
  made.set(path.resolve(dir), await realOrResolved(dir));
}

/** Forget `dir`, when the worker removes or hands back the folder. */
export function unmarkWorkerCopy(dir: string): void {
  made.delete(path.resolve(dir));
}

/** Whether `dir` is, or is inside, a clone or copy this worker made. */
export async function isWorkerCopy(dir: string): Promise<boolean> {
  let real: string;
  try {
    real = await fs.realpath(dir);
  } catch {
    return false;
  }
  for (const root of made.values()) {
    const rel = path.relative(root, real);
    const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    if (!outside) return true;
  }
  return false;
}
