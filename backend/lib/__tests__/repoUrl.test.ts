import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BackendError } from '../../../server/runtime/values';
import { repoSourceFromUrl, scpToSshUrl } from '../repoUrl';

function rejects(url: string, from: 'manifest' | 'connect' = 'connect'): string {
  try {
    repoSourceFromUrl({ url }, from);
  } catch (e) {
    assert.ok(e instanceof BackendError, `${url}: ${String(e)}`);
    const data = e.data as { hint?: string; message?: string };
    assert.equal(data.hint, 'bad-repo-url', url);
    return data.message ?? '';
  }
  assert.fail(`${url} was accepted`);
}

/** Run `fn` with these settings in place of the deployment's, then restore them. */
function withEnv(env: Record<string, string>, fn: () => void): void {
  const before = { ...process.env };
  for (const k of [
    'LOCAL_SINGLE_USER',
    'STATECRAFT_ALLOW_PRIVATE_HOSTS',
    'STATECRAFT_BLOCK_PRIVATE_HOSTS',
    'GITHUB_URL',
  ]) {
    delete process.env[k];
  }
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    process.env = before;
  }
}

test('a github.com address becomes a GitHub repository', () => {
  withEnv({}, () => {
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
});

test('a GitHub Enterprise Server address becomes a GitHub repository when GITHUB_URL names it', () => {
  withEnv({ GITHUB_URL: 'https://github.example.com/' }, () => {
    assert.deepEqual(repoSourceFromUrl({ url: 'https://github.example.com/acme/ui' }, 'connect'), {
      kind: 'github',
      repo: 'acme/ui',
      ref: undefined,
    });
    assert.equal(repoSourceFromUrl({ url: 'https://github.com/acme/ui' }, 'connect').kind, 'git');
  });
});

test('any other host becomes a Git repository, with nested groups kept', () => {
  withEnv({}, () => {
    assert.deepEqual(repoSourceFromUrl({ url: 'https://gitlab.com/acme/design/ui.git' }, 'connect'), {
      kind: 'git',
      host: 'gitlab.com',
      repoPath: 'acme/design/ui',
      ref: undefined,
    });
  });
});

test('http addresses and any port are accepted', () => {
  withEnv({}, () => {
    assert.deepEqual(repoSourceFromUrl({ url: 'http://localhost:3000/acme/ui.git' }, 'connect'), {
      kind: 'git',
      host: 'http://localhost:3000',
      repoPath: 'acme/ui',
      ref: undefined,
    });
    assert.deepEqual(repoSourceFromUrl({ url: 'https://git.corp:8443/acme/ui' }, 'connect'), {
      kind: 'git',
      host: 'git.corp:8443',
      repoPath: 'acme/ui',
      ref: undefined,
    });
  });
});

test('addresses that are not plain repository addresses are refused', () => {
  withEnv({}, () => {
    for (const url of [
      'github.com/acme/ui',
      'ftp://github.com/acme/ui',
      'https://user:secret@github.com/acme/ui',
      'http://user@git.corp/acme/ui',
      'https://github.com/acme/ui?tab=code',
      'https://github.com/acme/ui#readme',
      'https://github.com/acme',
      'https://gitlab.com/',
    ]) {
      rejects(url);
    }
  });
});

test('SSH addresses are refused on a team server', () => {
  withEnv({}, () => {
    assert.match(rejects('git@github.com:acme/ui.git'), /SSH/);
    assert.match(rejects('ssh://git@git.corp/acme/ui.git'), /SSH/);
  });
});

test('SSH addresses are accepted in Local mode, as Git repositories', () => {
  withEnv({ LOCAL_SINGLE_USER: '1' }, () => {
    assert.deepEqual(repoSourceFromUrl({ url: 'git@github.com:acme/ui.git' }, 'connect'), {
      kind: 'git',
      host: 'ssh://git@github.com',
      repoPath: 'acme/ui',
      ref: undefined,
    });
    assert.deepEqual(repoSourceFromUrl({ url: 'ssh://git@Git.Corp:2222/acme/design/ui.git' }, 'connect'), {
      kind: 'git',
      host: 'ssh://git@git.corp:2222',
      repoPath: 'acme/design/ui',
      ref: undefined,
    });
    rejects('ssh://git@169.254.169.254/acme/ui.git');
  });
});

test('scp-style SSH addresses become ssh:// URLs', () => {
  assert.equal(scpToSshUrl('git@github.com:acme/ui.git'), 'ssh://git@github.com/acme/ui.git');
  assert.equal(scpToSshUrl('https://github.com/acme/ui'), 'https://github.com/acme/ui');
  assert.equal(scpToSshUrl('git@github.com:/abs/path'), 'git@github.com:/abs/path');
});

test('private hosts are allowed by default, and metadata hosts never are', () => {
  withEnv({}, () => {
    assert.equal(repoSourceFromUrl({ url: 'https://localhost/acme/ui' }, 'connect').kind, 'git');
    assert.equal(repoSourceFromUrl({ url: 'http://10.0.0.5/acme/ui' }, 'connect').kind, 'git');
    rejects('https://169.254.169.254/latest/meta-data');
  });
});

test('STATECRAFT_BLOCK_PRIVATE_HOSTS refuses private hosts, even with the allow setting', () => {
  withEnv({ STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true', STATECRAFT_ALLOW_PRIVATE_HOSTS: 'true' }, () => {
    rejects('https://localhost/acme/ui');
    rejects('http://10.0.0.5:3000/acme/ui');
    rejects('https://169.254.169.254/latest/meta-data');
    assert.equal(repoSourceFromUrl({ url: 'https://gitlab.com/acme/ui' }, 'connect').kind, 'git');
  });
});

test('a manifest error names the field in statecraft.yaml', () => {
  withEnv({}, () => {
    assert.match(rejects('ftp://github.com/acme/ui', 'manifest'), /repo\.url in statecraft\.yaml/);
    assert.doesNotMatch(rejects('ftp://github.com/acme/ui', 'connect'), /statecraft\.yaml/);
  });
});
