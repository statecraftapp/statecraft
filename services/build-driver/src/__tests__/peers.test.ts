import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { devPeerFacadePlugin, ownRuntimeWarning, planPeers } from '../peers';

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

/** Write `node_modules/<name>/package.json` and the files given, under `root`. */
function installPackage(root: string, pkg: Record<string, unknown>, files: Record<string, string> = {}): void {
  const dir = path.join(root, 'node_modules', String(pkg.name));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  for (const [file, body] of Object.entries(files)) writeFileSync(path.join(dir, file), body);
}

test('the dev server facade takes its names from the browser entry, not the Node entry', async () => {
  // Shaped like react-router-dom 7: `node` resolves to a file with a default
  // export, `import` to an ES module with none. Vite pre-bundles the `import`
  // file, so the facade must not re-export `default`.
  const root = tempDir('sc-peers-dev-');
  writeFileSync(path.join(root, 'package.json'), '{"name":"app"}');
  installPackage(root, { name: 'react', version: '18.3.1', main: 'index.js' }, { 'index.js': '' });
  installPackage(root, { name: 'react-dom', version: '18.3.1', main: 'index.js' }, { 'index.js': '' });
  installPackage(
    root,
    {
      name: 'react-router-dom',
      version: '7.18.7',
      exports: { '.': { node: { default: './node.mjs' }, import: { default: './browser.mjs' } } },
    },
    {
      'node.mjs': 'export const MemoryRouter = 1;\nexport default { MemoryRouter };\n',
      'browser.mjs': 'export const MemoryRouter = 1;\n',
    },
  );

  const plan = planPeers(root, path.join(root, '.scratch'), { live: true });
  const facade = plan.facades.get('react-router-dom');
  assert.ok(facade, 'react-router-dom gets a facade');
  const code = await devPeerFacadePlugin(plan, root).load(facade);
  assert.equal(code, 'export { MemoryRouter } from "react-router-dom";\n');
});
