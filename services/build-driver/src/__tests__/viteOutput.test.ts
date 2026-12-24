import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { missingBundle, outputKeys, tagHookErrors } from '../adapters/vite';

// Temporary folders made by these tests. They are removed when the file's tests end.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('outputKeys lists the repo’s output settings, from an object or a list', () => {
  assert.deepEqual(outputKeys({ codeSplitting: {}, manualChunks: () => '' }), ['codeSplitting', 'manualChunks']);
  assert.deepEqual(outputKeys([{ dir: 'a' }, { dir: 'b', format: 'cjs' }]), ['dir', 'format']);
  assert.deepEqual(outputKeys(undefined), []);
});

test('missingBundle lists what the build wrote and names a framework folder', () => {
  const out = tempDir('sc-missing-');
  mkdirSync(path.join(out, 'client', 'assets'), { recursive: true });
  writeFileSync(path.join(out, 'client', 'index.js'), '');
  writeFileSync(path.join(out, 'client', 'bundle.css'), '');
  writeFileSync(path.join(out, 'client', 'assets', 'chunk.js'), '');
  const err = missingBundle(out);
  assert.match(err.detail, /client\/index\.js/);
  assert.match(err.detail, /client\/bundle\.css/);
  assert.doesNotMatch(err.detail, /chunk\.js/);
  assert.match(err.suggestion ?? '', /TanStack Start/);
});

test('an error from a plugin config hook carries the plugin name', async () => {
  const plugin = tagHookErrors({
    name: 'react-router',
    configResolved: () => {
      throw new Error('The React Router Vite plugin requires the use of a Vite config file');
    },
    config: { order: 'pre' as const, handler: () => ({ base: '/' }) },
  });
  await assert.rejects(async () => (plugin.configResolved as () => Promise<void>)(), (e: unknown) => (e as { plugin?: string }).plugin === 'react-router');
  assert.equal(plugin.config.order, 'pre');
  assert.deepEqual(await plugin.config.handler(), { base: '/' });
  // A plugin reused by a rebuild is not wrapped again, and a frozen one is left as it is.
  const once = plugin.configResolved;
  assert.equal(tagHookErrors(plugin).configResolved, once);
  const frozen = Object.freeze({ name: 'frozen', buildStart: () => {} });
  assert.equal(tagHookErrors(frozen), frozen);
});
