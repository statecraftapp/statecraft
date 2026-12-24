// A cancel stops git during a clone, rather than after the clone finishes.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { RepoCloneError, updateCachedCheckout, withGitAbortSignal } from '../repoIngest/git';
import { watchForCancel } from '../componentImport/cancel';

/** A git server that accepts the connection and never answers. */
async function silentServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const held: http.ServerResponse[] = [];
  const server = http.createServer((_req, res) => {
    held.push(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/repo.git`,
    close: () =>
      new Promise((r) => {
        for (const res of held) res.destroy();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

test('a cancelled clone stops git and removes the half-made folder', async (t) => {
  const server = await silentServer();
  const parent = mkdtempSync(path.join(tmpdir(), 'sc-cancel-clone-'));
  t.after(async () => {
    await server.close();
    rmSync(parent, { recursive: true, force: true });
  });
  const dir = path.join(parent, 'checkout');
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(
    withGitAbortSignal(controller.signal, () =>
      updateCachedCheckout(dir, { cloneUrl: server.url, canonicalUrl: server.url, tokenOpts: [] }),
    ),
    (err: unknown) => err instanceof RepoCloneError && err.kind === 'cancelled',
  );
  assert.ok(Date.now() - started < 5000, 'git stopped soon after the cancel');
  assert.equal(existsSync(dir), false);
});

test('a git call after the cancel does not start', async () => {
  const controller = new AbortController();
  controller.abort();
  const dir = path.join(tmpdir(), 'sc-cancel-never-made');
  await assert.rejects(
    withGitAbortSignal(controller.signal, () =>
      updateCachedCheckout(dir, { cloneUrl: 'http://127.0.0.1:9/x.git', canonicalUrl: 'x', tokenOpts: [] }),
    ),
    (err: unknown) => err instanceof RepoCloneError && err.kind === 'cancelled',
  );
  assert.equal(existsSync(dir), false);
});

test('the cancel watcher aborts its signal once the run is cancel_requested', async () => {
  let status = 'building';
  const watch = watchForCancel(
    { getRunStatus: async () => ({ status }) },
    't',
    'run1' as Id<'runs'>,
    20,
  );
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(watch.signal.aborted, false);
  status = 'cancel_requested';
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(watch.signal.aborted, true);
  watch.stop();
});

test('a stopped cancel watcher stops asking', async () => {
  let polls = 0;
  const watch = watchForCancel(
    {
      getRunStatus: async () => {
        polls += 1;
        return { status: 'building' };
      },
    },
    't',
    'run1' as Id<'runs'>,
    10,
  );
  await new Promise((r) => setTimeout(r, 50));
  watch.stop();
  const seen = polls;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(polls, seen);
});
