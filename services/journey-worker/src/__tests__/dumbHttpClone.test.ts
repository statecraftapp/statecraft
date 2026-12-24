// A dumb-http git server serves the repository as plain files and cannot send
// a shallow clone. The clone runs again without `--depth` and says so.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, createReadStream, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkHttpTokenHost,
  FULL_CLONE_NOTE,
  runGitShallow,
  updateCachedCheckout,
  withGitCredential,
} from '../repoIngest/git';

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/** Serve `root` as plain files, the way a dumb-http git server does. */
async function serveFiles(root: string, authorization?: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (authorization && req.headers.authorization !== authorization) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const rel = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const file = path.join(root, path.normalize(rel));
    if (!file.startsWith(root)) {
      res.statusCode = 403;
      res.end();
      return;
    }
    try {
      if (!statSync(file).isFile()) throw new Error('not a file');
    } catch {
      res.statusCode = 404;
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

test('a clone from a dumb-http server runs again without --depth and says so', async (t) => {
  const work = tempDir('sc-dumb-work-');
  const served = tempDir('sc-dumb-served-');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  git(work, 'init', '--quiet', '-b', 'main');
  writeFileSync(path.join(work, 'a.txt'), 'one');
  git(work, 'add', '.');
  git(work, 'commit', '--quiet', '-m', 'one');
  const bare = path.join(served, 'repo.git');
  execFileSync('git', ['clone', '--quiet', '--bare', work, bare]);
  git(bare, 'update-server-info');
  const server = await serveFiles(served);
  t.after(async () => {
    await server.close();
    for (const d of [work, served]) rmSync(d, { recursive: true, force: true });
  });

  const dir = path.join(tempDir('sc-dumb-clone-'), 'checkout');
  const url = `${server.url}/repo.git`;
  const notes: string[] = [];
  await updateCachedCheckout(dir, { cloneUrl: url, canonicalUrl: url, ref: 'main', tokenOpts: [], notes });
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one');
  assert.deepEqual(notes, [FULL_CLONE_NOTE]);

  // The next run fetches into the kept checkout, which needs the same retry.
  writeFileSync(path.join(work, 'a.txt'), 'two');
  git(work, 'commit', '--quiet', '-am', 'two');
  git(work, 'push', '--quiet', bare, 'main');
  git(bare, 'update-server-info');
  const again: string[] = [];
  await updateCachedCheckout(dir, { cloneUrl: url, canonicalUrl: url, ref: 'main', tokenOpts: [], notes: again });
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two');
  assert.deepEqual(again, [FULL_CLONE_NOTE]);
  rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('a clone that carries a token over http connects to the address that was checked', async (t) => {
  const work = tempDir('sc-pin-work-');
  const served = tempDir('sc-pin-served-');
  execFileSync('git', ['-C', work, 'init', '--quiet', '-b', 'main']);
  writeFileSync(path.join(work, 'a.txt'), 'pinned');
  execFileSync('git', ['-C', work, 'add', '.']);
  execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'one']);
  const bare = path.join(served, 'repo.git');
  execFileSync('git', ['clone', '--quiet', '--bare', work, bare]);
  execFileSync('git', ['-C', bare, 'update-server-info']);
  const server = await serveFiles(served);
  t.after(async () => {
    await server.close();
    for (const d of [work, served]) rmSync(d, { recursive: true, force: true });
  });
  // `git.pin.invalid` has no DNS entry, so the clone works only if git uses
  // the address the check found.
  const port = new URL(server.url).port;
  const host = `http://git.pin.invalid:${port}`;
  // The server listens on 127.0.0.1 only, so git must move past ::1.
  const checked = await checkHttpTokenHost(host, async () => ['::1', '127.0.0.1']);
  assert.equal(checked.refusal, null);
  const dir = path.join(tempDir('sc-pin-clone-'), 'checkout');
  const url = `${host}/repo.git`;
  await updateCachedCheckout(dir, { cloneUrl: url, canonicalUrl: url, ref: 'main', tokenOpts: checked.gitOpts });
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'pinned');
  rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('runGitShallow leaves other git errors alone', async () => {
  const calls: string[][] = [];
  const failing = async (args: string[]) => {
    calls.push(args);
    throw Object.assign(new Error('git exited 128'), { stderr: 'fatal: repository not found' });
  };
  await assert.rejects(runGitShallow(['clone', '--depth', '1', 'x', 'y'], [], failing), /git exited 128/);
  assert.equal(calls.length, 1);
});

test('runGitShallow retries once without --depth when the server is dumb http', async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args.includes('--depth')) {
      throw Object.assign(new Error('git exited 128'), {
        stderr: 'fatal: dumb http transport does not support shallow capabilities',
      });
    }
    return '';
  };
  const notes: string[] = [];
  await runGitShallow(['clone', '--depth', '1', '--filter=blob:none', '--no-tags', 'x', 'y'], notes, run);
  assert.deepEqual(calls, [
    ['clone', '--depth', '1', '--filter=blob:none', '--no-tags', 'x', 'y'],
    ['clone', '--no-tags', 'x', 'y'],
  ]);
  assert.deepEqual(notes, [FULL_CLONE_NOTE]);
});

test('a clone signs in without the token on a command line', async (t) => {
  const work = tempDir('sc-auth-work-');
  execFileSync('git', ['-C', work, 'init', '--quiet', '-b', 'main']);
  writeFileSync(path.join(work, 'a.txt'), 'private');
  execFileSync('git', ['-C', work, 'add', '.']);
  execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'one']);
  const served = tempDir('sc-auth-served-');
  const bare = path.join(served, 'repo.git');
  execFileSync('git', ['clone', '--quiet', '--bare', work, bare]);
  execFileSync('git', ['-C', bare, 'update-server-info']);
  const token = "t@k:n%/'$x";
  const server = await serveFiles(served, `Basic ${Buffer.from(`user name:${token}`).toString('base64')}`);
  t.after(async () => {
    await server.close();
    for (const d of [work, served]) rmSync(d, { recursive: true, force: true });
  });
  const dir = path.join(tempDir('sc-auth-clone-'), 'checkout');
  const url = `${server.url}/repo.git`;
  const authed = url.replace('http://', `http://user%20name:${encodeURIComponent(token)}@`);

  await assert.rejects(updateCachedCheckout(dir, { cloneUrl: url, canonicalUrl: url, ref: 'main', tokenOpts: [] }));
  await withGitCredential(authed, async (tokenOpts) => {
    assert.equal(tokenOpts.some((a) => a.includes(token) || a.includes(encodeURIComponent(token))), false);
    await updateCachedCheckout(dir, { cloneUrl: url, canonicalUrl: url, ref: 'main', tokenOpts });
  });
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'private');
  assert.equal(readFileSync(path.join(dir, '.git/config'), 'utf8').includes('t@k'), false);
  rmSync(path.dirname(dir), { recursive: true, force: true });
});
