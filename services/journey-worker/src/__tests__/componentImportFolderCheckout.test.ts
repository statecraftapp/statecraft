import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { folderCheckoutNote } from '../componentImport/folderCheckout';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function checkout(): { dir: string; git: (...args: string[]) => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-folder-checkout-'));
  dirs.push(dir);
  const git = (...args: string[]) => {
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  };
  git('init', '--quiet', '-b', 'main');
  writeFileSync(path.join(dir, 'Button.tsx'), 'export const Button = () => null;\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'one');
  return { dir, git };
}

const base = { repo: 'acme/ui', ref: 'main' };

test('a folder on the pull request branch with nothing uncommitted needs no note', async () => {
  const { dir } = checkout();
  assert.equal(await folderCheckoutNote(dir, base), null);
});

test('a folder on another branch says where the pull request goes', async () => {
  const { dir, git } = checkout();
  git('checkout', '--quiet', '-b', 'feature/new-button');
  const note = await folderCheckoutNote(dir, base);
  assert.match(note ?? '', /on branch feature\/new-button/);
  assert.match(note ?? '', /goes to acme\/ui, branch main/);
});

test('uncommitted changes are noted, without changing the folder', async () => {
  const { dir } = checkout();
  writeFileSync(path.join(dir, 'Button.tsx'), 'export const Button = () => "changed";\n');
  const indexBefore = statSync(path.join(dir, '.git', 'index')).mtimeMs;
  const note = await folderCheckoutNote(dir, base);
  assert.match(note ?? '', /with changes that are not committed/);
  assert.equal(statSync(path.join(dir, '.git', 'index')).mtimeMs, indexBefore, 'the index is not rewritten');
  // With no stored branch, uncommitted changes are still noted.
  assert.match((await folderCheckoutNote(dir, undefined)) ?? '', /not committed/);
});

test('a folder that is not a git checkout needs no note', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-folder-plain-'));
  dirs.push(dir);
  assert.equal(await folderCheckoutNote(dir, base), null);
});
