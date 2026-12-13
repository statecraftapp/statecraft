// The worker sends every request that carries a git access token. These tests
// check it resolves the host first, refuses public addresses over http and
// metadata addresses always, connects only to the address it checked, and
// does not follow a redirect to another host.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { checkTarget, guardedFetch, GuardedFetchError, redirectRefusal, type GuardOptions } from '../gitHostRequests/guardedFetch';
import { handleGitHostJob } from '../gitHostRequests/processor';

const TOKEN = 'glpat-test-token-1234';

interface Seen {
  url: string;
  authorization?: string;
}

/** A local http server. `routes` maps a path to a handler. Records every request. */
async function server(
  routes: Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>,
): Promise<{ port: number; seen: Seen[]; close: () => Promise<void>; closeAll: () => void }> {
  const seen: Seen[] = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
    const route = routes[(req.url ?? '').split('?')[0]];
    if (route) route(req, res);
    else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as { port: number };
  return {
    port,
    seen,
    close: () => new Promise((r) => srv.close(() => r())),
    closeAll: () => srv.closeAllConnections(),
  };
}

/** A resolver that answers from a table and counts its lookups. */
function resolver(table: Record<string, string[] | (() => string[])>) {
  const calls: string[] = [];
  const resolve = async (name: string) => {
    calls.push(name);
    const entry = table[name];
    if (!entry) throw new Error('ENOTFOUND');
    return typeof entry === 'function' ? entry() : entry;
  };
  return { resolve, calls };
}

const PRIVATE_ALLOWED = { allowPrivate: true, allowSsh: false };

async function refusal(promise: Promise<unknown>): Promise<GuardedFetchError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof GuardedFetchError, String(err));
    return err;
  }
  assert.fail('the request was sent');
}

test('a host name that resolves to a public address is refused over http', async () => {
  const { resolve } = resolver({ 'git.example.com': ['93.184.216.34'] });
  const err = await refusal(
    guardedFetch('http://git.example.com/acme/ui.git/info/refs', { headers: { authorization: TOKEN } }, {
      ssrf: PRIVATE_ALLOWED,
      resolve,
    }),
  );
  assert.equal(err.reason, 'insecure_http');
  assert.match(err.message, /will not send your access token/);
});

test('a public IP address is refused over http, with no lookup', async () => {
  const { resolve, calls } = resolver({});
  const err = await refusal(checkTarget(new URL('http://203.0.113.5:3000/'), { ssrf: PRIVATE_ALLOWED, resolve }));
  assert.equal(err.reason, 'insecure_http');
  assert.deepEqual(calls, []);
});

test('one public address among private ones is enough to refuse http', async () => {
  const { resolve } = resolver({ 'git.corp': ['10.0.0.5', '93.184.216.34'] });
  const err = await refusal(checkTarget(new URL('http://git.corp:8080/'), { ssrf: PRIVATE_ALLOWED, resolve }));
  assert.equal(err.reason, 'insecure_http');
});

test('a host name that resolves to a metadata address is refused on every transport', async () => {
  const { resolve } = resolver({ 'sneaky.example.com': ['169.254.169.254'] });
  for (const url of ['http://sneaky.example.com/', 'https://sneaky.example.com/']) {
    const err = await refusal(checkTarget(new URL(url), { ssrf: PRIVATE_ALLOWED, resolve }));
    assert.equal(err.reason, 'blocked_host', url);
  }
});

test('private addresses are refused when the operator blocks them', async () => {
  const { resolve } = resolver({ 'git.corp': ['10.0.0.5'] });
  const err = await refusal(
    checkTarget(new URL('https://git.corp/'), { ssrf: { allowPrivate: false }, resolve }),
  );
  assert.equal(err.reason, 'blocked_host');
});

test('a host name that does not resolve is refused', async () => {
  const { resolve } = resolver({});
  const err = await refusal(checkTarget(new URL('http://git.corp/'), { ssrf: PRIVATE_ALLOWED, resolve }));
  assert.equal(err.reason, 'unreachable');
});

test('an internal http name that resolves to a private address gets the request', async (t) => {
  const srv = await server({ '/ok': (_req, res) => res.end('fine') });
  t.after(srv.close);
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const res = await guardedFetch(`http://git.corp:${srv.port}/ok`, { headers: { authorization: TOKEN } }, {
    ssrf: PRIVATE_ALLOWED,
    resolve,
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'fine');
  assert.equal(srv.seen[0].authorization, TOKEN);
});

test('a name with an IPv6 address the server does not listen on still gets the request', async (t) => {
  // The server listens on 127.0.0.1 only, so ::1 refuses the connection.
  const srv = await server({ '/ok': (_req, res) => res.end('second address') });
  t.after(srv.close);
  const { resolve } = resolver({ macbookpro: ['::1', '127.0.0.1'] });
  const res = await guardedFetch(`http://macbookpro:${srv.port}/ok`, { headers: { authorization: TOKEN } }, {
    ssrf: PRIVATE_ALLOWED,
    resolve,
    timeoutMs: 3000,
  });
  assert.equal(await res.text(), 'second address');
});

test('a name whose every address refuses the connection cannot be reached', async () => {
  const srv = await server({});
  const port = srv.port;
  await srv.close();
  const { resolve } = resolver({ macbookpro: ['::1', '127.0.0.1'] });
  const err = await refusal(
    guardedFetch(`http://macbookpro:${port}/ok`, {}, { ssrf: PRIVATE_ALLOWED, resolve, timeoutMs: 3000 }),
  );
  assert.equal(err.reason, 'unreachable');
});

test('the request connects to the address that was checked, even if the name changes after', async (t) => {
  const srv = await server({ '/ok': (_req, res) => res.end('pinned') });
  t.after(srv.close);
  // The first answer is the checked one. Any later lookup would get a public
  // address, which a second resolution at connect time would use.
  let answers = 0;
  const { resolve, calls } = resolver({
    'rebind.test': () => (answers++ === 0 ? ['127.0.0.1'] : ['93.184.216.34']),
  });
  const opts: GuardOptions = { ssrf: PRIVATE_ALLOWED, resolve, timeoutMs: 3000 };
  const res = await guardedFetch(`http://rebind.test:${srv.port}/ok`, { headers: { authorization: TOKEN } }, opts);
  assert.equal(await res.text(), 'pinned');
  assert.deepEqual(calls, ['rebind.test']);
});

test('a redirect to another host is refused, so the token stays with its host', async (t) => {
  const srv = await server({
    '/start': (_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', 'http://public.example.com/steal');
      res.end();
    },
  });
  t.after(srv.close);
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'], 'public.example.com': ['93.184.216.34'] });
  const err = await refusal(
    guardedFetch(`http://git.corp:${srv.port}/start`, { headers: { authorization: TOKEN } }, {
      ssrf: PRIVATE_ALLOWED,
      resolve,
    }),
  );
  assert.equal(err.reason, 'redirect');
  assert.equal(srv.seen.length, 1);
});

test('a redirect to another port on the same host is refused', async (t) => {
  const srv = await server({
    '/start': (_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', `http://git.corp:${srv.port + 1}/other`);
      res.end();
    },
  });
  t.after(srv.close);
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const err = await refusal(
    guardedFetch(`http://git.corp:${srv.port}/start`, { headers: { authorization: TOKEN } }, { ssrf: PRIVATE_ALLOWED, resolve }),
  );
  assert.equal(err.reason, 'redirect');
  assert.equal(srv.seen.length, 1);
});

test('a redirect from https to http, or to another port, is refused on the same host', () => {
  const from = new URL('https://git.corp/start');
  assert.match(redirectRefusal(from, new URL('http://git.corp/moved')) ?? '', /http:\/\/git\.corp/);
  assert.ok(redirectRefusal(from, new URL('https://git.corp:8443/moved')));
  assert.ok(redirectRefusal(new URL('http://git.corp:8080/a'), new URL('http://git.corp:8081/b')));
  assert.ok(redirectRefusal(from, new URL('https://other.corp/moved')));
  // Allowed: the same address, and http to https on the default ports.
  assert.equal(redirectRefusal(from, new URL('https://git.corp/moved')), null);
  assert.equal(redirectRefusal(new URL('http://git.corp/a'), new URL('https://git.corp/b')), null);
});

test('a redirect on the same host is followed and checked again', async (t) => {
  const srv = await server({
    '/start': (_req, res) => {
      res.statusCode = 301;
      res.setHeader('location', '/moved');
      res.end();
    },
    '/moved': (_req, res) => res.end('here'),
  });
  t.after(srv.close);
  const { resolve, calls } = resolver({ 'git.corp': ['127.0.0.1'] });
  const res = await guardedFetch(`http://git.corp:${srv.port}/start`, {}, { ssrf: PRIVATE_ALLOWED, resolve });
  assert.equal(await res.text(), 'here');
  assert.deepEqual(calls, ['git.corp', 'git.corp']);
});

test('a host that drips its reply never idles, but is stopped at the deadline', async (t) => {
  const timers: NodeJS.Timeout[] = [];
  const srv = await server({
    '/slow': (_req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.flushHeaders();
      // 1 byte every 50 ms: well inside the idle limit, for ever.
      timers.push(setInterval(() => res.write('x'), 50));
    },
  });
  t.after(async () => {
    for (const timer of timers) clearInterval(timer);
    srv.closeAll();
    await srv.close();
  });
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const started = Date.now();
  const err = await refusal(
    guardedFetch(`http://git.corp:${srv.port}/slow`, {}, {
      ssrf: PRIVATE_ALLOWED,
      resolve,
      timeoutMs: 2000,
      deadlineMs: 400,
    }),
  );
  assert.equal(err.reason, 'unreachable');
  assert.match(err.message, /did not answer in time/);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test('a host that never sends its headers is stopped at the deadline', async (t) => {
  const srv = await server({ '/silent': () => {} });
  t.after(async () => {
    srv.closeAll();
    await srv.close();
  });
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const err = await refusal(
    guardedFetch(`http://git.corp:${srv.port}/silent`, {}, { ssrf: PRIVATE_ALLOWED, resolve, timeoutMs: 5000, deadlineMs: 300 }),
  );
  assert.match(err.message, /did not answer in time/);
});

test('the deadline covers redirects as well as each request', async (t) => {
  const srv = await server({
    '/a': (_req, res) => setTimeout(() => {
      res.statusCode = 302;
      res.setHeader('location', '/b');
      res.end();
    }, 250),
    '/b': (_req, res) => setTimeout(() => res.end('late'), 250),
  });
  t.after(async () => {
    srv.closeAll();
    await srv.close();
  });
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const err = await refusal(
    guardedFetch(`http://git.corp:${srv.port}/a`, {}, { ssrf: PRIVATE_ALLOWED, resolve, deadlineMs: 400 }),
  );
  assert.match(err.message, /did not answer in time/);
});

test('a reply larger than the cap is refused, whether or not it declares its length', async (t) => {
  const srv = await server({
    '/declared': (_req, res) => {
      res.setHeader('content-length', '5000');
      res.end('x'.repeat(5000));
    },
    '/streamed': (_req, res) => {
      res.write('x'.repeat(600));
      res.end('x'.repeat(600));
    },
    '/small': (_req, res) => res.end('x'.repeat(500)),
  });
  t.after(srv.close);
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const opts: GuardOptions = { ssrf: PRIVATE_ALLOWED, resolve, maxBodyBytes: 1000 };
  for (const path of ['/declared', '/streamed']) {
    const err = await refusal(guardedFetch(`http://git.corp:${srv.port}${path}`, {}, opts));
    assert.match(err.message, /too large a reply/, path);
  }
  const ok = await guardedFetch(`http://git.corp:${srv.port}/small`, {}, opts);
  assert.equal((await ok.text()).length, 500);
});

test('a job for a public http host is refused before any request, and the result holds no token', async () => {
  const { resolve } = resolver({ 'git.example.com': ['93.184.216.34'] });
  const result = await handleGitHostJob(
    { kind: 'refs', target: 'http://git.example.com', repoPath: 'acme/ui', scheme: 'oauth2', token: TOKEN },
    { ssrf: PRIVATE_ALLOWED, resolve },
  );
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'insecure_http');
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('a credential check against a private http git server signs in the way a clone does', async (t) => {
  const srv = await server({
    '/acme/ui.git/info/refs': (req, res) => {
      if (!req.headers.authorization) {
        res.statusCode = 401;
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/x-git-upload-pack-advertisement');
      res.end('001e# service=git-upload-pack\n0000');
    },
  });
  t.after(srv.close);
  const { resolve } = resolver({ gitea: ['127.0.0.1'] });
  const result = await handleGitHostJob(
    {
      kind: 'verify',
      target: `http://gitea:${srv.port}`,
      repoPath: 'acme/ui',
      scheme: 'basic',
      username: 'dev',
      provider: 'generic',
      token: TOKEN,
    },
    { ssrf: PRIVATE_ALLOWED, resolve },
  );
  assert.ok(result.ok && result.kind === 'verify' && result.check.ok, JSON.stringify(result));
  const expected = `Basic ${Buffer.from(`dev:${TOKEN}`).toString('base64')}`;
  assert.equal(srv.seen[0].authorization, expected);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('a job ends at its own deadline, even when each request is within its limit', async (t) => {
  const srv = await server({
    '/acme/ui.git/info/refs': (_req, res) => setTimeout(() => res.end('001e# service=git-upload-pack\n0000'), 400),
  });
  t.after(async () => {
    srv.closeAll();
    await srv.close();
  });
  const { resolve } = resolver({ gitea: ['127.0.0.1'] });
  const started = Date.now();
  const result = await handleGitHostJob(
    { kind: 'refs', target: `http://gitea:${srv.port}`, repoPath: 'acme/ui', scheme: 'oauth2', token: TOKEN },
    { ssrf: PRIVATE_ALLOWED, resolve },
    150,
  );
  // The ref listing reports a host it could not reach as its own result.
  assert.deepEqual(result, { ok: true, kind: 'refs', refs: { ok: false, error: 'unreachable' } });
  assert.ok(Date.now() - started < 380, 'the job stopped before the host answered');
});

test('a call never passes the deadline it is given as a time', async (t) => {
  const srv = await server({ '/slow': (_req, res) => setTimeout(() => res.end('late'), 400) });
  t.after(async () => {
    srv.closeAll();
    await srv.close();
  });
  const { resolve } = resolver({ 'git.corp': ['127.0.0.1'] });
  const err = await refusal(
    guardedFetch(`http://git.corp:${srv.port}/slow`, {}, { ssrf: PRIVATE_ALLOWED, resolve, deadlineAt: Date.now() + 100 }),
  );
  assert.match(err.message, /did not answer in time/);
});
