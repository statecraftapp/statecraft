import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  acquireDirLock,
  acquireRepoCheckout,
  evictRepoCache,
  normaliseRepoUrl,
  repoCacheKey,
} from '../repoIngest/repoCache';
import { gitEnv } from '../repoIngest/git';

// Temporary folders made by these tests. They are removed when the file's tests end.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('spellings of one repository share a cache key', () => {
  const a = repoCacheKey('GitHub.com', 'Acme/Design-System.git');
  assert.equal(a, repoCacheKey('github.com', '/acme/design-system/'));
  assert.notEqual(a, repoCacheKey('github.com', 'acme/design-system-2'));
  assert.notEqual(a, repoCacheKey('gitlab.com', 'acme/design-system'));
  assert.equal(normaliseRepoUrl('GitHub.com', 'Acme/X.git'), 'https://github.com/acme/x');
  assert.match(a, /^[a-z0-9-]+$/);
});

test('one run at a time holds a checkout', async () => {
  const base = tempDir('sc-repo-cache-');
  const first = await acquireRepoCheckout('github.com', 'acme/ds', base);
  assert.ok(first);
  assert.equal(await acquireRepoCheckout('github.com', 'acme/ds', base), null);
  const other = await acquireRepoCheckout('github.com', 'acme/other', base);
  assert.ok(other);
  await first.release();
  const again = await acquireRepoCheckout('github.com', 'acme/ds', base);
  assert.ok(again);
  assert.equal(again.dir, first.dir);
  await again.release();
  await other.release();
});

test('a lock left by a dead process, or an old lock, is taken over', async () => {
  const dir = tempDir('sc-repo-lock-');
  // A pid that is not running.
  writeFileSync(path.join(dir, 'lock'), JSON.stringify({ pid: 2 ** 22 + 7, host: hostname(), at: Date.now() }));
  const release = await acquireDirLock(dir);
  assert.ok(release);
  await release();
  // Held by this live process, so not taken over.
  writeFileSync(path.join(dir, 'lock'), JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }));
  assert.equal(await acquireDirLock(dir), null);
  // Held by this live process, but 7 hours old.
  writeFileSync(
    path.join(dir, 'lock'),
    JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() - 7 * 3600_000 }),
  );
  assert.ok(await acquireDirLock(dir));
});

test('eviction removes old and excess checkouts, but not one in use', async () => {
  const base = tempDir('sc-repo-evict-');
  const now = Date.now();
  const day = 24 * 3600_000;
  const entry = (name: string, ageDays: number) => {
    mkdirSync(path.join(base, name, 'checkout'), { recursive: true });
    writeFileSync(path.join(base, name, 'meta.json'), JSON.stringify({ lastUsedAt: now - ageDays * day }));
  };
  entry('fresh-a', 1);
  entry('fresh-b', 2);
  entry('fresh-c', 3);
  entry('stale', 20);
  entry('stale-busy', 30);
  await acquireDirLock(path.join(base, 'stale-busy'));
  const removed = await evictRepoCache(base, { now, maxRepos: 2, keep: 'fresh-c' });
  assert.deepEqual(removed.sort(), ['fresh-b', 'stale']);
  assert.ok(existsSync(path.join(base, 'fresh-a')));
  assert.ok(existsSync(path.join(base, 'fresh-c')));
  assert.ok(existsSync(path.join(base, 'stale-busy')));
});

test('git sees the user credentials in Local mode only', () => {
  const env = { PATH: '/bin', HOME: '/h', SSH_AUTH_SOCK: '/s', GIT_CONFIG_GLOBAL: '/g', ANTHROPIC_API_KEY: 'k' };
  const team = gitEnv(env, false);
  assert.deepEqual(Object.keys(team).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'HOME', 'PATH']);
  assert.equal(team.GIT_CONFIG_GLOBAL, '/dev/null');
  const local = gitEnv(env, true);
  assert.equal(local.SSH_AUTH_SOCK, '/s');
  assert.equal(local.GIT_CONFIG_GLOBAL, '/g');
  assert.equal(local.ANTHROPIC_API_KEY, undefined);
});

test('a kept checkout moves to the new commit and keeps node_modules until a lockfile changes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { updateCachedCheckout } = await import('../repoIngest/git');
  const origin = tempDir('sc-origin-');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', origin, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  git('init', '--quiet', '-b', 'main');
  writeFileSync(path.join(origin, 'package-lock.json'), '{"v":1}');
  writeFileSync(path.join(origin, 'a.txt'), 'one');
  git('add', '.');
  git('commit', '--quiet', '-m', 'one');

  const dir = path.join(tempDir('sc-kept-'), 'checkout');
  const urls = { cloneUrl: `file://${origin}`, canonicalUrl: `file://${origin}`, ref: 'main', tokenOpts: [] };
  await updateCachedCheckout(dir, urls);
  mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  writeFileSync(path.join(dir, 'leftover.txt'), 'from the last run');

  writeFileSync(path.join(origin, 'a.txt'), 'two');
  git('commit', '--quiet', '-am', 'two');
  await updateCachedCheckout(dir, urls);
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two');
  assert.ok(existsSync(path.join(dir, 'node_modules', 'x')));
  assert.equal(existsSync(path.join(dir, 'leftover.txt')), false);

  // With a separate build account, packages belong in its copy instead.
  process.env.STATECRAFT_BUILD_SOCKET = '/nonexistent/runner.sock';
  try {
    await updateCachedCheckout(dir, urls);
  } finally {
    delete process.env.STATECRAFT_BUILD_SOCKET;
  }
  assert.equal(existsSync(path.join(dir, 'node_modules')), false);
  mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });

  writeFileSync(path.join(origin, 'package-lock.json'), '{"v":2}');
  git('commit', '--quiet', '-am', 'three');
  await updateCachedCheckout(dir, urls);
  assert.equal(existsSync(path.join(dir, 'node_modules')), false);
});

test('a cancel after the fetch lets the checkout of a kept folder finish', async () => {
  const { execFileSync } = await import('node:child_process');
  const { chmodSync, readFileSync } = await import('node:fs');
  const { updateCachedCheckout, withGitAbortSignal } = await import('../repoIngest/git');
  const origin = tempDir('sc-origin-');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', origin, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  git('init', '--quiet', '-b', 'main');
  writeFileSync(path.join(origin, 'a.txt'), 'one');
  git('add', '.');
  git('commit', '--quiet', '-m', 'one');
  const dir = path.join(tempDir('sc-kept-'), 'checkout');
  const urls = { cloneUrl: `file://${origin}`, canonicalUrl: `file://${origin}`, ref: 'main', tokenOpts: [] };
  await updateCachedCheckout(dir, urls);

  // The checkout's hook marks that the checkout has started, then holds it
  // open long enough for the cancel to land part way through.
  const started = path.join(tempDir('sc-hook-'), 'started');
  const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, `#!/bin/sh\ntouch '${started}'\nsleep 1\n`);
  chmodSync(hook, 0o755);
  writeFileSync(path.join(origin, 'a.txt'), 'two');
  git('commit', '--quiet', '-am', 'two');

  const controller = new AbortController();
  const watch = setInterval(() => {
    if (existsSync(started)) controller.abort();
  }, 10);
  try {
    await withGitAbortSignal(controller.signal, () => updateCachedCheckout(dir, urls));
  } finally {
    clearInterval(watch);
  }
  assert.ok(controller.signal.aborted, 'the cancel landed during the checkout');
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two');
  assert.equal(existsSync(path.join(dir, '.git', 'index.lock')), false);
});
