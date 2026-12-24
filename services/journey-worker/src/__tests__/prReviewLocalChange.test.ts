import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { changeLabel, readLocalChange, reviewProjectName } from '../prReview/localChange.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('reads the working tree against the base commit, including uncommitted edits', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pr-review-local-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'Button.tsx'), 'export const Button = () => <button>Save</button>;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'feature');
    writeFileSync(path.join(dir, 'Button.tsx'), 'export const Button = () => <button>Send</button>;\n');
    writeFileSync(path.join(dir, 'Card.tsx'), 'export const Card = () => <div />;\n');
    git(dir, 'add', 'Card.tsx');
    git(dir, 'commit', '-q', '-m', 'card');
    const head = git(dir, 'rev-parse', 'HEAD');

    const change = await readLocalChange({ folder: dir, baseSha: base, baseRef: 'main', headSha: head, prNumber: 0 });
    assert.match(change.diffText, /Card\.tsx/);
    // The Button edit is not committed, and still counts.
    assert.match(change.diffText, /Send/);
    assert.equal(change.prMetadata.changedFiles, 2);
    assert.equal(change.prMetadata.headRef, 'feature');
    assert.equal(change.prMetadata.title, 'Changes on feature against main');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a base the checkout does not have is a readable error', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pr-review-local-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    await assert.rejects(
      readLocalChange({ folder: dir, baseSha: 'deadbeef', baseRef: 'main', headSha: 'deadbeef', prNumber: 3 }),
      /git could not compare/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a review with no pull request number names its change "Local change", not "PR #0"', () => {
  assert.equal(reviewProjectName(42, 'Checkout'), 'PR #42: Checkout');
  assert.equal(reviewProjectName(0, 'Twenty test'), 'Local change: Twenty test');
  assert.equal(changeLabel(0), 'Local change');
});
