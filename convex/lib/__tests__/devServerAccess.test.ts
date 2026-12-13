import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderDevServers, signedDevServerPath } from '../devServerAccess';

const server = (port: number, startedAtMs: number) => ({
  origin: `http://127.0.0.1:${port}`,
  entry: '/e.js',
  peers: [],
  preambles: [],
  startedAtMs,
});

test("a person's own servers come first, newest first, then the team server's", () => {
  const ordered = orderDevServers([server(1, 100), server(2, 300), server(3, 200)], server(9, 50));
  assert.deepEqual(
    ordered.map((s) => s.origin),
    ['http://127.0.0.1:2', 'http://127.0.0.1:3', 'http://127.0.0.1:1', 'http://127.0.0.1:9'],
  );
  assert.deepEqual(orderDevServers([], undefined), []);
});

test('with hosting off, a team dev server an older Local stack left is ignored', () => {
  const ordered = orderDevServers([server(1, 100)], server(9, 50), false);
  assert.deepEqual(
    ordered.map((s) => s.origin),
    ['http://127.0.0.1:1'],
  );
  assert.deepEqual(orderDevServers([], server(9, 50), false), []);
});

test("a team server reached by a signed path is given without its loopback origin", () => {
  const [team] = orderDevServers([], { ...server(9, 1), basePath: '/dev/x/9/n.s/' });
  assert.equal(team.origin, '');
});

test('signed paths need the secret, and a new one is made each time', async () => {
  const before = process.env.DEV_SERVER_ACCESS_SECRET;
  try {
    delete process.env.DEV_SERVER_ACCESS_SECRET;
    assert.equal(await signedDevServerPath('k97ds', 5173), null);
    process.env.DEV_SERVER_ACCESS_SECRET = 'secret';
    const a = await signedDevServerPath('k97ds', 5173);
    const b = await signedDevServerPath('k97ds', 5173);
    assert.match(a!, /^\/dev\/k97ds\/5173\/[\w-]+\.[\w-]+\/$/);
    assert.notEqual(a, b);
  } finally {
    if (before === undefined) delete process.env.DEV_SERVER_ACCESS_SECRET;
    else process.env.DEV_SERVER_ACCESS_SECRET = before;
  }
});
