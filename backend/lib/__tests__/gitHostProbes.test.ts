import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobBaseUrl, runGitHostJob, type FetchLike } from '../gitHostProbes';

const TOKEN = 'glpat-test-token-1234';

/** A fetch that answers from a table of URL prefixes and records each URL. */
function fakeFetch(routes: Array<[string, () => Response]>): { fetchImpl: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const hit = routes.find(([prefix]) => url.startsWith(prefix));
    return hit ? hit[1]() : new Response(null, { status: 404 });
  };
  return { fetchImpl, urls };
}

const advert = () => new Response('001e# service=git-upload-pack\n0000', { status: 200 });

test('a credential the host refuses is reported as rejected', async () => {
  const { fetchImpl } = fakeFetch([['http://gitea:3000/acme/ui.git/info/refs', () => new Response(null, { status: 401 })]]);
  const result = await runGitHostJob(
    { kind: 'verify', target: 'http://gitea:3000', repoPath: 'acme/ui', scheme: 'bearer', provider: 'generic', token: TOKEN },
    fetchImpl,
  );
  assert.deepEqual(result, { ok: true, kind: 'verify', check: { ok: false, error: 'rejected' } });
});

test('a host that answers GitLab\'s user endpoint is found to be a GitLab, and its permissions are read', async () => {
  const { fetchImpl, urls } = fakeFetch([
    ['https://git.acme.com/acme/ui.git/info/refs', advert],
    ['https://git.acme.com/api/v4/user', () => Response.json({ id: 7, username: 'dev' })],
    ['https://git.acme.com/api/v4/personal_access_tokens/self', () => Response.json({ scopes: ['read_repository'] })],
  ]);
  const result = await runGitHostJob(
    { kind: 'verify', target: 'git.acme.com', repoPath: 'acme/ui', scheme: 'bearer', provider: 'generic', token: TOKEN },
    fetchImpl,
  );
  assert.ok(result.ok && result.kind === 'verify' && result.check.ok);
  assert.equal(result.check.identity?.label, 'dev');
  assert.ok(urls.some((u) => u.includes('personal_access_tokens/self')));
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('a GitHub token\'s repositories are listed, and a refused token says so', async () => {
  const ok = fakeFetch([['https://api.github.com/user/repos', () => Response.json([{ full_name: 'acme/ui', private: true }])]]);
  const listed = await runGitHostJob({ kind: 'githubRepos', target: 'https://api.github.com', token: TOKEN }, ok.fetchImpl);
  assert.deepEqual(listed, {
    ok: true,
    kind: 'githubRepos',
    listing: { unauthorized: false, repos: [{ fullName: 'acme/ui', private: true, language: null }] },
  });
  const refused = fakeFetch([['https://api.github.com/user/repos', () => new Response(null, { status: 401 })]]);
  const out = await runGitHostJob({ kind: 'githubRepos', target: 'https://api.github.com', token: TOKEN }, refused.fetchImpl);
  assert.ok(out.ok && out.kind === 'githubRepos' && out.listing.unauthorized);
});

test('the worker checks the git host for git host jobs and the API address for GitHub jobs', () => {
  assert.equal(jobBaseUrl({ kind: 'refs', target: 'http://git.corp:8080' }), 'http://git.corp:8080');
  assert.equal(jobBaseUrl({ kind: 'gitlabProjects', target: 'gitlab.com' }), 'https://gitlab.com');
  assert.equal(jobBaseUrl({ kind: 'githubUser', target: 'https://api.github.com' }), 'https://api.github.com');
});
