import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  builtinName,
  describeImporter,
  findBuiltinImport,
  mapToSource,
  NODE_IMPORTS_FILE,
  nodeImportsPlugin,
  pickImporter,
} from '../nodeImports';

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

test('the import of a built-in is found in a built file', () => {
  const code = 'const a = 1;\nimport http from "node:http";\nconst b = require("fs");\n';
  assert.deepEqual(findBuiltinImport(code, 'http'), { line: 1, column: 12 });
  assert.deepEqual(findBuiltinImport(code, 'fs'), { line: 2, column: 10 });
  assert.equal(findBuiltinImport(code, 'path'), undefined);
  // `node:https` is not `node:http`.
  assert.equal(findBuiltinImport('import "node:https";', 'http'), undefined);
});

test('a source map position maps to the source file and line', () => {
  // Line 0: column 0 maps to a.ts line 1. Line 1: column 0 maps to b.ts
  // line 3, column 10 maps to b.ts line 5.
  const map = { version: 3, sources: ['a.ts', 'b.ts'], mappings: 'AAAA;ACEA,UAEA' };
  assert.deepEqual(mapToSource(map, 0, 4), { source: 'a.ts', line: 1 });
  assert.deepEqual(mapToSource(map, 1, 2), { source: 'b.ts', line: 3 });
  assert.deepEqual(mapToSource(map, 1, 12), { source: 'b.ts', line: 5 });
  assert.equal(mapToSource(map, 5, 0), undefined);
});

// LibreChat, reduced: the design system imports a workspace package whose
// built file imports `node:http`.
function workspace(t: test.TestContext, withMap: boolean): { repo: string; built: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-node-source-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'client');
  const pkg = path.join(root, 'data-provider');
  mkdirSync(repo, { recursive: true });
  mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  writeFileSync(path.join(repo, 'package.json'), '{"name":"@librechat/client"}');
  writeFileSync(path.join(pkg, 'package.json'), '{"name":"librechat-data-provider"}');
  const built = path.join(pkg, 'dist', 'index.mjs');
  writeFileSync(built, 'const x = 1;\nimport http from "node:http";\nexport { x, http };\n');
  if (withMap) {
    writeFileSync(
      `${built}.map`,
      JSON.stringify({ version: 3, sources: ['../src/index.ts', '../src/request.ts'], mappings: 'AAAA;ACEA' }),
    );
  }
  return { repo, built };
}

test('a built file with a source map names the source file and line', (t) => {
  const { repo, built } = workspace(t, true);
  assert.deepEqual(describeImporter(repo, built, 'http'), {
    source: '../data-provider/src/request.ts:3',
    from: '../data-provider/dist/index.mjs',
  });
});

test('a built file of another package with no source map names the package', (t) => {
  const { repo, built } = workspace(t, false);
  assert.deepEqual(describeImporter(repo, built, 'http'), {
    source: '../data-provider/dist/index.mjs',
    package: 'librechat-data-provider',
  });
});

test("a file in the design system's own package is named as it is", (t) => {
  const { repo } = workspace(t, false);
  const own = path.join(repo, 'src', 'actions.ts');
  mkdirSync(path.dirname(own), { recursive: true });
  writeFileSync(own, "import 'node:http';\n");
  assert.equal(describeImporter(repo, own, 'http'), 'src/actions.ts');
});
