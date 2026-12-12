import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unprocessedTailwind } from '../tailwindCheck';

test('finds Tailwind rules left in a built stylesheet', () => {
  assert.deepEqual(unprocessedTailwind('@import"tailwindcss";@theme{--color-brand:#0b6e4f}'), ['@import "tailwindcss"', '@theme']);
  assert.deepEqual(unprocessedTailwind("@import 'tailwindcss/preflight' layer(base);"), ['@import "tailwindcss"']);
  assert.deepEqual(unprocessedTailwind('@tailwind base;@tailwind utilities;'), ['@tailwind']);
});

test('passes a stylesheet Tailwind has processed', () => {
  assert.deepEqual(unprocessedTailwind('.bg-brand{background-color:var(--color-brand)}.theme-dark{color:#fff}'), []);
});
