// PR review reads a GitLab merge request from the host the user connected,
// with the user's token. These tests check the requests go through
// `guardedFetch`, so the token is never sent to a public address over http
// or to a metadata address.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { GuardedFetchError, type GuardOptions } from '../gitHostRequests/guardedFetch';
import { fetchPrDiff, fetchPrMetadata, type PrSource } from '../prReview/prApi';

const TOKEN = 'glpat-pr-review-token-5678';

function guard(table: Record<string, string[]>): GuardOptions & { calls: string[] } {
  const calls: string[] = [];
  return {
    ssrf: { allowPrivate: true, allowSsh: false },
    calls,
    resolve: async (name: string) => {
      calls.push(name);
      const answer = table[name];
      if (!answer) throw new Error('ENOTFOUND');
      return answer;
    },
  };
}

function source(host: string): PrSource {
  return { provider: 'gitlab', host, repoPath: 'acme/ui', prNumber: 7, accessToken: TOKEN };
}

async function refusal(promise: Promise<unknown>): Promise<GuardedFetchError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof GuardedFetchError, String(err));
    return err;
  }
  assert.fail('the request was sent');
}

test('PR review does not send a GitLab token over http to a host that now resolves to a public address', async () => {
  const opts = guard({ 'git.corp': ['93.184.216.34'] });
  const meta = await refusal(fetchPrMetadata(source('http://git.corp'), opts));
  assert.equal(meta.reason, 'insecure_http');
  const diff = await refusal(fetchPrDiff(source('http://git.corp'), opts));
  assert.equal(diff.reason, 'insecure_http');
  assert.deepEqual(opts.calls, ['git.corp', 'git.corp']);
});

test('PR review does not send a GitLab token to a metadata address', async () => {
  const opts = guard({ 'gitlab.example.com': ['169.254.169.254'] });
  const err = await refusal(fetchPrMetadata(source('gitlab.example.com'), opts));
  assert.equal(err.reason, 'blocked_host');
});

test('PR review reads a merge request from a private http GitLab through the checked address', async (t) => {
  const seen: Array<{ url: string; authorization?: string }> = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
    if (req.url === '/api/v4/projects/acme%2Fui/merge_requests/7') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ iid: 7, title: 'Add button', description: null, changes_count: '3' }));
    } else if (req.url === '/api/v4/projects/acme%2Fui/merge_requests/7/raw_diffs') {
      res.end('diff --git a/a.ts b/a.ts\n');
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => srv.close(() => r())));
  const { port } = srv.address() as { port: number };
  const opts = guard({ 'git.corp': ['127.0.0.1'] });
  const meta = await fetchPrMetadata(source(`http://git.corp:${port}`), opts);
  assert.equal(meta.title, 'Add button');
  assert.equal(meta.changedFiles, 3);
  const diff = await fetchPrDiff(source(`http://git.corp:${port}`), opts);
  assert.match(diff, /^diff --git/);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => s.authorization === `Bearer ${TOKEN}`));
});
