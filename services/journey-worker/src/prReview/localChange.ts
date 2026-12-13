// The change a `statecraft pr-review` run reviews: a checkout on this machine
// against a base commit. Local mode only, where the worker shares the
// machine with the checkout.
//
// The diff is the working tree against the base commit, so it includes edits
// the user has not committed yet. New files show only once git tracks them
// (`git add`). The metadata stands in for what the host's API returns for a
// pull request.

import { spawn } from 'node:child_process';
import { resolveLocalFolder } from '../localFolder.js';
import { parseDiffFiles, type PrMetadata } from './prApi.js';

/**
 * How a review names its change: "PR #42", or "Local change" for a
 * `statecraft pr-review` run with no pull request number, which the run
 * stores as 0.
 */
export function changeLabel(prNumber: number): string {
  return prNumber > 0 ? `PR #${prNumber}` : 'Local change';
}

/** The name of a review's project for one journey, such as "PR #42: Checkout". */
export function reviewProjectName(prNumber: number, journeyName: string): string {
  return `${changeLabel(prNumber)}: ${journeyName}`;
}

function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr }));
  });
}

export async function readLocalChange(args: {
  folder: string;
  baseSha: string;
  baseRef: string;
  headSha: string;
  prNumber: number;
}): Promise<{ repoRoot: string; diffText: string; prMetadata: PrMetadata }> {
  const repoRoot = await resolveLocalFolder(args.folder);
  const diff = await runGit(repoRoot, ['diff', '--no-color', '--no-ext-diff', args.baseSha]);
  if (diff.code !== 0) {
    throw new Error(`git could not compare ${repoRoot} with ${args.baseRef}: ${diff.stderr.trim().slice(0, 300)}`);
  }
  const branch = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headRef = branch.code === 0 ? branch.stdout.trim() : 'HEAD';
  return {
    repoRoot,
    diffText: diff.stdout,
    prMetadata: {
      number: args.prNumber,
      title: args.prNumber > 0 ? `Pull request #${args.prNumber}` : `Changes on ${headRef} against ${args.baseRef}`,
      body: '',
      baseRef: args.baseRef,
      baseSha: args.baseSha,
      headRef,
      headSha: args.headSha,
      changedFiles: parseDiffFiles(diff.stdout).length,
      changedFilesApproximate: false,
      author: '',
    },
  };
}
