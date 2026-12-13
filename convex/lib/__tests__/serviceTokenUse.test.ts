import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LAST_USED_RESOLUTION_MS, shouldTouchLastUsed } from '../serviceTokenUse';

test('a token never used gets lastUsedAt', () => {
  assert.equal(shouldTouchLastUsed(undefined, 1_000), true);
});

test('calls within a minute of the last write do not write again', () => {
  const t = 10_000_000;
  assert.equal(shouldTouchLastUsed(t, t), false);
  assert.equal(shouldTouchLastUsed(t, t + 1_000), false);
  assert.equal(shouldTouchLastUsed(t, t + LAST_USED_RESOLUTION_MS - 1), false);
});

test('a call a minute or more after the last write writes again', () => {
  const t = 10_000_000;
  assert.equal(shouldTouchLastUsed(t, t + LAST_USED_RESOLUTION_MS), true);
});

test('a lastUsedAt in the future is corrected', () => {
  assert.equal(shouldTouchLastUsed(5_000, 1_000), true);
});

test('the service token check writes lastUsedAt only through this rule', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../serviceTokens.ts', import.meta.url), 'utf8');
  const writes = source.match(/lastUsedAt: /g) ?? [];
  assert.equal(writes.length, 1, 'one write of lastUsedAt');
  assert.match(source, /if \(shouldTouchLastUsed\(row\.lastUsedAt, now\)\) await ctx\.db\.patch/);
});
