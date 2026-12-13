import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureResult, takeWarnings, warn } from '../failure';
import { DriverError } from '../types';

const ctx = { styles: [], withNote: (s: string | undefined) => s };

test('a failed build keeps the warnings found before it failed', () => {
  takeWarnings();
  warn({ code: 'own_runtime_missing', message: 'The repo has no React of its own.' });
  const result = failureResult(new DriverError('Vite is not installed', 'Could not find the `vite` package.'), ctx);
  assert.equal(result.ok, false);
  assert.deepEqual(result.warnings.map((w) => w.code), ['own_runtime_missing']);
  // The list is emptied, so the next result does not repeat them.
  assert.deepEqual(takeWarnings(), []);
});

test('a bundler error with no warnings sends an empty list', () => {
  takeWarnings();
  const result = failureResult(new Error('Unexpected token'), ctx);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.error.title, 'Build failed');
});
