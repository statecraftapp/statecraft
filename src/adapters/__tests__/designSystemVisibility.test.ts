import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isUnpublishedPreview } from '../designSystemVisibility';

test('a PR preview row is skipped only until it publishes', () => {
  assert.equal(isUnpublishedPreview({ prReviewRunId: 'run1' }), true);
  assert.equal(isUnpublishedPreview({ prReviewRunId: 'run1', publishedBundle: { jsHash: 'a' } }), false);
  // A design system that is not a PR preview is always loaded, published or not.
  assert.equal(isUnpublishedPreview({}), false);
});
