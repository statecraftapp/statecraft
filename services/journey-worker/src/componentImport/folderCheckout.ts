// A note for a component import that reads the folder connected on this
// computer in place of the design system's stored repository.
//
// The file the import reads becomes `baseSource`, the "before" a later
// handoff works from. A pull request from that handoff goes to the stored
// repository. When the folder is on another branch, or has changes that are
// not committed, the "before" may hold changes that are not on the branch the
// pull request goes to, and they can show up in the handoff. The note says so
// on the run page. It reads git state only and changes nothing in the folder.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv } from '../repoIngest/git.js';

const run = promisify(execFile);

/** The repository and branch a pull request from this edit goes to. */
export interface PrBase {
  repo?: string;
  ref?: string;
}

async function git(dir: string, args: string[]): Promise<string | null> {
  try {
    // `--no-optional-locks` stops `git status` refreshing the index, so
    // nothing in the user's `.git` is written.
    const { stdout } = await run('git', ['--no-optional-locks', '-C', dir, ...args], {
      env: gitEnv(),
      timeout: 10_000,
    });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * The note to show, or null when the folder matches the pull request's branch
 * with nothing uncommitted, or is not a git checkout. With no stored branch,
 * only uncommitted changes are reported, since the default branch's name is
 * not known here.
 */
export async function folderCheckoutNote(folder: string, base: PrBase | undefined): Promise<string | null> {
  const branchOut = await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branchOut === null) return null;
  const branch = branchOut.trim();
  const status = await git(folder, ['status', '--porcelain', '--untracked-files=no']);
  const uncommitted = Boolean(status?.trim());
  const otherBranch = Boolean(base?.ref) && branch !== base?.ref;
  if (!uncommitted && !otherBranch) return null;

  const where = branch === 'HEAD' ? 'a commit that is not on a branch' : `branch ${branch}`;
  const state = [
    otherBranch ? `on ${where}` : '',
    uncommitted ? 'with changes that are not committed' : '',
  ]
    .filter(Boolean)
    .join(', ');
  const target = [base?.repo, base?.ref ? `branch ${base.ref}` : ''].filter(Boolean).join(', ');
  return (
    `This import read the folder on this computer, which is ${state}. ` +
    `A pull request from this edit goes to ${target || "the design system's repository"}. ` +
    'The component as read here may differ from that branch, and the difference can show up in the handoff.'
  );
}
