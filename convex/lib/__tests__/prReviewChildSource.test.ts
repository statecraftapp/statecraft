import assert from 'node:assert/strict';
import test from 'node:test';
import { prReviewChildSource } from '../prReviewChildSource';

const base = { repo: 'acme/ui', headSha: 'abc1234' };

test('a review of a local checkout builds and renders that folder in place', () => {
  assert.deepEqual(prReviewChildSource({ ...base, localCheckout: { path: '/Users/a/ui', baseRef: 'main' } }), {
    repoSource: { kind: 'folder', label: 'acme/ui' },
    folderLocalPath: '/Users/a/ui',
  });
});

test('a review of a GitHub pull request clones it at the head commit', () => {
  assert.deepEqual(prReviewChildSource(base), { repoSource: { kind: 'github', repo: 'acme/ui', ref: 'abc1234' } });
});

test('a review of a GitLab merge request clones it from its host', () => {
  assert.deepEqual(prReviewChildSource({ ...base, provider: 'gitlab', host: 'git.example.com' }), {
    repoSource: { kind: 'git', host: 'git.example.com', repoPath: 'acme/ui', gitProvider: 'gitlab', ref: 'abc1234' },
  });
});
