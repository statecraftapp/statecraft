import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDateTime } from '../relativeTime';

test('a date and time read "15 December 2026 at 10:51am"', () => {
  assert.equal(formatDateTime(new Date(2026, 11, 15, 10, 51).getTime()), '15 December 2026 at 10:51am');
  assert.equal(formatDateTime(new Date(2026, 0, 3, 0, 5).getTime()), '3 January 2026 at 12:05am');
  assert.equal(formatDateTime(new Date(2026, 0, 3, 12, 0).getTime()), '3 January 2026 at midday');
  assert.equal(formatDateTime(new Date(2026, 0, 3, 0, 0).getTime()), '3 January 2026 at midnight');
  assert.equal(formatDateTime(new Date(2026, 0, 3, 23, 9).getTime()), '3 January 2026 at 11:09pm');
});
