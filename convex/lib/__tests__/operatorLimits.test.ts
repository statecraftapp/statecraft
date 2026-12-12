import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bundleByteLimits,
  capMb,
  commentNotifyLimits,
  imageUploadLimits,
  largestBundleBlobBytes,
  overCap,
} from '../operatorLimits';

const MB = 1024 * 1024;
const LOCAL = { LOCAL_SINGLE_USER: '1' };

test('a team server with no settings uses the default rate limits', () => {
  assert.deepEqual(imageUploadLimits({}), { perHour: 60, perDay: 300 });
  assert.deepEqual(commentNotifyLimits({}), { perHour: 60, perDay: 300 });
});

test('Local mode has no rate limits', () => {
  assert.equal(imageUploadLimits(LOCAL), null);
  assert.equal(commentNotifyLimits(LOCAL), null);
});

test('operator settings change the rate limits', () => {
  assert.deepEqual(
    imageUploadLimits({ STATECRAFT_IMAGE_UPLOADS_PER_HOUR: '10', STATECRAFT_IMAGE_UPLOADS_PER_DAY: ' 50 ' }),
    { perHour: 10, perDay: 50 },
  );
  assert.deepEqual(
    commentNotifyLimits({
      STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR: '120',
      STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY: '1000',
    }),
    { perHour: 120, perDay: 1000 },
  );
});

test('an invalid setting falls back to the default', () => {
  for (const raw of ['', '0', '-5', '1.5', 'lots']) {
    assert.deepEqual(imageUploadLimits({ STATECRAFT_IMAGE_UPLOADS_PER_HOUR: raw }), { perHour: 60, perDay: 300 }, raw);
  }
});

test('a team server with no settings uses the default bundle caps', () => {
  assert.deepEqual(bundleByteLimits({}), {
    jsMaxBytes: 30 * MB,
    cssMaxBytes: 16 * MB,
    totalMaxBytes: 40 * MB,
  });
});

test('operator settings change the bundle caps, in MB', () => {
  assert.deepEqual(
    bundleByteLimits({
      STATECRAFT_BUNDLE_JS_MAX_MB: '100',
      STATECRAFT_BUNDLE_CSS_MAX_MB: '20',
      STATECRAFT_BUNDLE_TOTAL_MAX_MB: '200',
    }),
    { jsMaxBytes: 100 * MB, cssMaxBytes: 20 * MB, totalMaxBytes: 200 * MB },
  );
});

test('Local mode has no bundle byte caps, even with settings', () => {
  assert.deepEqual(bundleByteLimits({ ...LOCAL, STATECRAFT_BUNDLE_JS_MAX_MB: '5' }), {
    jsMaxBytes: null,
    cssMaxBytes: null,
    totalMaxBytes: null,
  });
});

test('the largest blob is the biggest cap, or none in Local mode', () => {
  assert.equal(largestBundleBlobBytes(bundleByteLimits({})), 40 * MB);
  assert.equal(largestBundleBlobBytes(bundleByteLimits({ STATECRAFT_BUNDLE_JS_MAX_MB: '106' })), 106 * MB);
  assert.equal(largestBundleBlobBytes(bundleByteLimits(LOCAL)), null);
});

test('overCap treats a null cap as no cap', () => {
  assert.equal(overCap(106 * MB, null), false);
  assert.equal(overCap(30 * MB, 30 * MB), false);
  assert.equal(overCap(30 * MB + 1, 30 * MB), true);
  assert.equal(capMb(30 * MB), 30);
});
