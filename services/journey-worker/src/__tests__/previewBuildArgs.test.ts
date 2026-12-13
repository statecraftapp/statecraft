import assert from 'node:assert/strict';
import test from 'node:test';
import { previewPublishArgs } from '../export/previewBuild';
import { STATECRAFT_CLONE_FLAG } from '../dsImport/bundlerRunner';

test('a preview build in the worker copy installs again with lifecycle scripts', () => {
  // Verify installed there with --ignore-scripts and left no install record.
  const args = previewPublishArgs('/tmp/clone/statecraft.yaml', 'acme-ui', true);
  assert.deepEqual(args, [
    'publish',
    '--slug',
    'acme-ui',
    '--manifest',
    '/tmp/clone/statecraft.yaml',
    '--non-interactive',
    STATECRAFT_CLONE_FLAG,
  ]);
});

test('a preview build never marks a folder the worker did not make as a clone', () => {
  assert.equal(previewPublishArgs('/Users/sam/acme/statecraft.yaml', 'acme-ui', false).includes(STATECRAFT_CLONE_FLAG), false);
});
