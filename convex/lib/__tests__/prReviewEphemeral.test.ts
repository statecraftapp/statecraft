import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  keepEndedPreview,
  keepPreviewAtRunEnd,
  PUBLISHED_PREVIEW_TTL_MS,
  UNPUBLISHED_PREVIEW_GRACE_MS,
} from '../prReviewEphemeral';

const now = 1_000_000_000_000;
const published = { publishedBundle: { jsHash: 'a' } };

test('a runner preview that published is kept for its preview links', () => {
  const run = { buildMode: 'runner', updatedAt: now - UNPUBLISHED_PREVIEW_GRACE_MS * 2 };
  assert.equal(keepEndedPreview(published, run, now), true);
  assert.equal(keepEndedPreview(published, { ...run, updatedAt: now - PUBLISHED_PREVIEW_TTL_MS - 1 }, now), false);
  assert.equal(keepPreviewAtRunEnd(published, run), true);
});

// "Twenty UI (PR preview)": the run failed before it published, and the row
// stayed for 14 days.
test('a runner preview that never published is reaped after the grace period', () => {
  const run = { buildMode: 'runner', updatedAt: now - UNPUBLISHED_PREVIEW_GRACE_MS - 1 };
  assert.equal(keepEndedPreview({}, run, now), false);
  assert.equal(keepEndedPreview({}, { ...run, updatedAt: now - 1000 }, now), true, 'the worker may still be finishing');
  assert.equal(keepPreviewAtRunEnd({}, run), false);
});

test('a worker-built preview is reaped after the grace period, published or not', () => {
  const run = { updatedAt: now - UNPUBLISHED_PREVIEW_GRACE_MS - 1 };
  assert.equal(keepEndedPreview(published, run, now), false);
  assert.equal(keepPreviewAtRunEnd(published, run), false);
});
