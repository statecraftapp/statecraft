import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { tailwindWarning, unprocessedTailwind } from '../tailwindCheck';

test('finds Tailwind rules left in a built stylesheet', () => {
  assert.deepEqual(unprocessedTailwind('@import"tailwindcss";@theme{--color-brand:#0b6e4f}'), ['@import "tailwindcss"', '@theme']);
  assert.deepEqual(unprocessedTailwind("@import 'tailwindcss/preflight' layer(base);"), ['@import "tailwindcss"']);
  assert.deepEqual(unprocessedTailwind('@tailwind base;@tailwind utilities;'), ['@tailwind']);
});

test('passes a stylesheet Tailwind has processed', () => {
  assert.deepEqual(unprocessedTailwind('.bg-brand{background-color:var(--color-brand)}.theme-dark{color:#fff}'), []);
});

test('the Tailwind warning names the setting for the bundler that built', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'sc-tailwind-'));
  try {
    writeFileSync(path.join(out, 'bundle.css'), '@import "tailwindcss";');
    const tsdown = tailwindWarning(out, 'tsdown');
    assert.match(tsdown?.message ?? '', /css: \{ transformer: 'postcss' \}/);
    assert.doesNotMatch(tsdown?.message ?? '', /Vite plugin/);
    const vite = tailwindWarning(out, 'vite');
    assert.match(vite?.message ?? '', /Vite plugin/);
    assert.doesNotMatch(vite?.message ?? '', /transformer/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
