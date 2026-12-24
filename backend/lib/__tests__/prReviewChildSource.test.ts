import assert from 'node:assert/strict';
import test from 'node:test';
import { checkoutRelativePath, prReviewChildSource, prReviewManifestMissingMessage } from '../prReviewChildSource';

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

test('a manifest path must stay inside the checkout', () => {
  assert.equal(checkoutRelativePath('packages/ui/statecraft.yaml'), 'packages/ui/statecraft.yaml');
  assert.equal(checkoutRelativePath('./packages\\ui//statecraft.yaml'), 'packages/ui/statecraft.yaml');
  assert.equal(checkoutRelativePath('../other/statecraft.yaml'), null);
  assert.equal(checkoutRelativePath('packages/../../statecraft.yaml'), null);
  assert.equal(checkoutRelativePath('/etc/statecraft.yaml'), null);
  assert.equal(checkoutRelativePath('C:/ui/statecraft.yaml'), null);
  assert.equal(checkoutRelativePath('  '), null);
});

test('the missing-manifest message names the path that was looked for', () => {
  assert.match(prReviewManifestMissingMessage(undefined), /--manifest <path>/);
  assert.match(prReviewManifestMissingMessage('packages/ui/statecraft.yaml'), /`packages\/ui\/statecraft.yaml`/);
  assert.match(prReviewManifestMissingMessage('../x.yaml'), /not inside the checkout/);
});
