import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { addImportHashes, moduleHashes, peersHash } from '../liveModules';

function outDir(t: { after: (f: () => void) => void }, files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sc-modules-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, files);
  return dir;
}
function write(dir: string, files: Record<string, string>) {
  for (const [rel, code] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), code);
  }
}

const BUILD = {
  'bundle.js': "import { r } from './assets/react.js';\nimport { b } from './assets/button.js';\nexport const x = () => import('./assets/lazy.js');",
  'assets/react.js': 'export const r = 1;',
  'assets/button.js': "import { r } from './react.js';\nexport const b = r;",
  'assets/lazy.js': 'export default 1;',
  'peers/react.js': "export { r as default } from '../assets/react.js';",
};

test('a change gives the file and the files that import it new addresses', (t) => {
  const dir = outDir(t, BUILD);
  const plain = new Set(['peers/react.js']);
  const before = moduleHashes(dir, plain);
  write(dir, { 'assets/button.js': "import { r } from './react.js';\nexport const b = r + 1;" });
  const after = moduleHashes(dir, plain);
  assert.notEqual(after.hashes.get('assets/button.js'), before.hashes.get('assets/button.js'));
  assert.notEqual(after.hashes.get('bundle.js'), before.hashes.get('bundle.js'));
  assert.equal(after.hashes.get('assets/react.js'), before.hashes.get('assets/react.js'));
  assert.equal(after.hashes.get('assets/lazy.js'), before.hashes.get('assets/lazy.js'));
  assert.equal(peersHash(after), peersHash(before));
});

test('relative imports get the hash, and peer entries keep their plain address', (t) => {
  const dir = outDir(t, { ...BUILD, 'bundle.js': `${BUILD['bundle.js']}\nimport './peers/react.js';\nimport 'react';` });
  const mods = moduleHashes(dir, new Set(['peers/react.js']));
  const out = addImportHashes(`${BUILD['bundle.js']}\nimport './peers/react.js';\nimport 'react';`, 'bundle.js', mods);
  assert.match(out, new RegExp(`'./assets/react.js\\?h=${mods.hashes.get('assets/react.js')}'`));
  assert.match(out, /import\('\.\/assets\/lazy\.js\?h=[0-9a-f]{16}'\)/);
  assert.match(out, /import '\.\/peers\/react\.js';/);
  assert.match(out, /import 'react';/);
  const peer = addImportHashes(BUILD['peers/react.js'], 'peers/react.js', mods);
  assert.match(peer, new RegExp(`'../assets/react.js\\?h=${mods.hashes.get('assets/react.js')}'`));
});

test('a change under a peer entry changes the peers hash', (t) => {
  const dir = outDir(t, BUILD);
  const plain = new Set(['peers/react.js']);
  const before = peersHash(moduleHashes(dir, plain));
  write(dir, { 'assets/react.js': 'export const r = 2;' });
  assert.notEqual(peersHash(moduleHashes(dir, plain)), before);
});

test('chunks that import each other in a loop still get hashes', (t) => {
  const dir = outDir(t, { 'a.js': "import './b.js';", 'b.js': "import './a.js';" });
  const mods = moduleHashes(dir, new Set());
  assert.equal(mods.hashes.size, 2);
  assert.equal(mods.hashes.get('a.js'), mods.hashes.get('b.js'));
});
