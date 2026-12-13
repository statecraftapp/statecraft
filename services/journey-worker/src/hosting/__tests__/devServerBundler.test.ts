import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manifestDeclaresBundler } from '../repoUpdates';

test('a design system with no build.bundler has no dev server to start', () => {
  assert.equal(manifestDeclaresBundler('build:\n  entry: src/index.ts\n  framework: react\n'), false);
  assert.equal(manifestDeclaresBundler('build:\n  bundler: ""\n'), false);
  assert.equal(manifestDeclaresBundler('slug: ui\n'), false);
});

test('a design system with build.bundler gets a dev server', () => {
  assert.equal(manifestDeclaresBundler('build:\n  entry: src/index.ts\n  bundler: vite\n'), true);
});

test('a manifest that does not parse is left for the start to report', () => {
  assert.equal(manifestDeclaresBundler('build: [unclosed'), true);
});
