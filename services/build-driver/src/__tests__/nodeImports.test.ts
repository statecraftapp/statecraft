import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { builtinName, NODE_IMPORTS_FILE, nodeImportsPlugin, pickImporter } from '../nodeImports';

test('Node built-ins are named without the node: prefix, and nothing else counts', () => {
  assert.equal(builtinName('node:http'), 'http');
  assert.equal(builtinName('http'), 'http');
  assert.equal(builtinName('fs/promises'), 'fs/promises');
  assert.equal(builtinName('react'), undefined);
  assert.equal(builtinName('./http'), undefined);
});

test('the importer named is the first one outside node_modules', () => {
  assert.equal(pickImporter(['/r/node_modules/a/index.js', '/r/src/actions.ts']), '/r/src/actions.ts');
  assert.equal(pickImporter(['/r/node_modules/a/index.js']), '/r/node_modules/a/index.js');
  assert.equal(pickImporter([]), undefined);
});

test('a Rollup build records which repo file imports each Node built-in', async (t) => {
  const { rollup } = await import('rollup');
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-node-imports-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const scratch = path.join(repo, '.statecraft-live-build', 'ui');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  // A file from an earlier build is removed when the plugin starts.
  writeFileSync(path.join(scratch, NODE_IMPORTS_FILE), '{"fs":"src/old.ts"}');
  // The shape tsdown left in LibreChat's bundle: a bare import kept for its
  // side effects, with nothing using it.
  writeFileSync(path.join(repo, 'src', 'actions.ts'), "import 'node:http';\nexport const a = 1;\n");
  writeFileSync(path.join(repo, 'src', 'index.js'), "export { a } from './actions.ts';\n");
  const bundle = await rollup({
    input: path.join(repo, 'src', 'index.js'),
    external: (id) => builtinName(id) !== undefined,
    plugins: [nodeImportsPlugin(scratch, repo)],
    onwarn: () => {},
  });
  await bundle.generate({ format: 'es' });
  await bundle.close();
  const recorded = JSON.parse(readFileSync(path.join(scratch, NODE_IMPORTS_FILE), 'utf8'));
  assert.deepEqual(recorded, { http: 'src/actions.ts' });
});
