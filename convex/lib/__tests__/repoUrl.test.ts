import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConvexError } from 'convex/values';
import { repoSourceFromUrl } from '../repoUrl';

function rejects(url: string, from: 'manifest' | 'connect' = 'connect'): string {
  try {
    repoSourceFromUrl({ url }, from);
  } catch (e) {
    assert.ok(e instanceof ConvexError, `${url}: ${String(e)}`);
    const data = e.data as { hint?: string; message?: string };
    assert.equal(data.hint, 'bad-repo-url', url);
    return data.message ?? '';
  }
  assert.fail(`${url} was accepted`);
}

test('a github.com address becomes a GitHub repository', () => {
  assert.deepEqual(repoSourceFromUrl({ url: 'https://github.com/acme/ui', branch: ' next ' }, 'connect'), {
    kind: 'github',
    repo: 'acme/ui',
    ref: 'next',
  });
  assert.deepEqual(repoSourceFromUrl({ url: 'https://github.com/acme/ui.git/' }, 'connect'), {
    kind: 'github',
    repo: 'acme/ui',
    ref: undefined,
  });
});

test('any other host becomes a Git repository, with nested groups kept', () => {
  assert.deepEqual(repoSourceFromUrl({ url: 'https://gitlab.com/acme/design/ui.git' }, 'connect'), {
    kind: 'git',
    host: 'gitlab.com',
    repoPath: 'acme/design/ui',
    ref: undefined,
  });
});

test('addresses that are not plain https are refused', () => {
  for (const url of [
    'github.com/acme/ui',
    'http://github.com/acme/ui',
    'https://user:secret@github.com/acme/ui',
    'https://github.com/acme/ui?tab=code',
    'https://github.com/acme/ui#readme',
    'https://github.com/acme',
    'https://gitlab.com/',
  ]) {
    rejects(url);
  }
});

test('private and metadata hosts are refused unless the deployment allows them', () => {
  const before = { ...process.env };
  delete process.env.LOCAL_SINGLE_USER;
  delete process.env.STATECRAFT_ALLOW_PRIVATE_HOSTS;
  try {
    rejects('https://localhost/acme/ui');
    rejects('https://169.254.169.254/latest/meta-data');
    process.env.STATECRAFT_ALLOW_PRIVATE_HOSTS = 'true';
    assert.equal(repoSourceFromUrl({ url: 'https://localhost/acme/ui' }, 'connect').kind, 'git');
    rejects('https://169.254.169.254/latest/meta-data');
  } finally {
    process.env = before;
  }
});

test('a manifest error names the field in statecraft.yaml', () => {
  assert.match(rejects('http://github.com/acme/ui', 'manifest'), /repo\.url in statecraft\.yaml/);
  assert.doesNotMatch(rejects('http://github.com/acme/ui', 'connect'), /statecraft\.yaml/);
});
