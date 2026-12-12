import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { ownRuntimeWarning, planPeers } from '../peers';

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

/** A repo folder with `vue` installed at the version given. */
function repoWithVue(version: string): string {
  const root = tempDir('sc-peers-');
  writeFileSync(path.join(root, 'package.json'), '{"name":"app"}');
  const dir = path.join(root, 'node_modules', 'vue');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'vue', version, main: 'index.js' }));
  writeFileSync(path.join(dir, 'index.js'), '');
  return root;
}

test('a Vue 3 repo gets a vue peer that points at the full build, and a server renderer', () => {
  const root = repoWithVue('3.5.47');
  const plan = planPeers(root, path.join(root, '.scratch'), { framework: 'vue' });
  assert.equal(plan.framework, 'vue');
  assert.deepEqual([...plan.facades.keys()], ['vue', 'vue/server-renderer']);
  assert.equal(
    readFileSync(plan.facades.get('vue')!, 'utf8'),
    'export * from "vue/dist/vue.esm-bundler.js";\n',
  );
  assert.equal(ownRuntimeWarning(plan), null);
});

test('a live Vue build leaves out the server renderer', () => {
  const root = repoWithVue('3.4.0');
  const plan = planPeers(root, path.join(root, '.scratch'), { framework: 'vue', live: true });
  assert.deepEqual([...plan.facades.keys()], ['vue']);
});

test('a Vue 2 repo gets no peers, and the warning names the version', () => {
  const root = repoWithVue('2.7.16');
  const plan = planPeers(root, path.join(root, '.scratch'), { framework: 'vue' });
  assert.equal(plan.facades.size, 0);
  const warning = ownRuntimeWarning(plan);
  assert.equal(warning?.code, 'own_vue_unavailable');
  assert.match(warning!.message, /This repo uses Vue 2\. Frames need Vue 3/);
});
