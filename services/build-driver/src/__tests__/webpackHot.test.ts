import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hashJs } from '../liveServer';
import { unhashCssNames } from '../serveWebpack';

test('live CSS file names lose their hash', () => {
  const extract = { options: { filename: 'static/[name].[contenthash].css', chunkFilename: 'static/[id].[contenthash:8].css' } };
  unhashCssNames(extract);
  assert.deepEqual(extract.options, { filename: 'static/[name].css', chunkFilename: 'static/[id].css' });
});

test('a CSS name made of a hash alone gets the chunk id', () => {
  const next = { options: { filename: 'static/css/[contenthash].css' } };
  unhashCssNames(next);
  assert.equal(next.options.filename, 'static/css/[id].css');
});

test('other plugin options are left alone', () => {
  const html = { options: { filename: 'index.[contenthash].html' } };
  unhashCssNames(html);
  assert.equal(html.options.filename, 'index.[contenthash].html');
  unhashCssNames({});
  unhashCssNames(null);
});

test('hot-update files do not count as a change to the code', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sc-hash-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'bundle.js'), 'a');
  const ignored = (rel: string) => /\.hot-update\./.test(rel);
  const before = hashJs(dir, ignored);
  writeFileSync(path.join(dir, '12.abc.hot-update.mjs'), 'b');
  writeFileSync(path.join(dir, 'runtime.abc.hot-update.json.mjs'), 'c');
  assert.equal(hashJs(dir, ignored), before);
  writeFileSync(path.join(dir, 'bundle.js'), 'd');
  assert.notEqual(hashJs(dir, ignored), before);
});

test('a style entry that is not a file is named when it cannot be resolved', async () => {
  const { unresolvedStyle } = await import('../styleErrors');
  assert.equal(unresolvedStyle('[UNRESOLVED_IMPORT] Could not resolve "uno.css" in statecraft-entry.js', ['/r/src/index.css', 'uno.css']), 'uno.css');
  assert.equal(unresolvedStyle('Module not found: Can\'t resolve \'uno.css\'', ['uno.css']), 'uno.css');
  assert.equal(unresolvedStyle('Something else failed in uno.css', ['uno.css']), null);
  assert.equal(unresolvedStyle('Could not resolve "x"', ['uno.css']), null);
});
