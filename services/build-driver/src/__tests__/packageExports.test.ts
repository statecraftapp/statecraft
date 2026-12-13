import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isInstalledFile, packageName, PACKAGE_EXPORTS_FILE, packageExportsPlugin } from '../packageExports';

test('a bare import names its package, and a path or alias does not', () => {
  assert.equal(packageName('@usememos/ui'), '@usememos/ui');
  assert.equal(packageName('@usememos/ui/button'), '@usememos/ui');
  assert.equal(packageName('lucide-react'), 'lucide-react');
  assert.equal(packageName('./Button'), undefined);
  assert.equal(packageName('@/components/Button'), undefined);
  assert.equal(packageName('/abs/Button'), undefined);
  assert.equal(packageName('node:fs'), undefined);
});

test('only a file inside node_modules counts as installed', () => {
  assert.equal(isInstalledFile('/r/node_modules/.pnpm/x@1/node_modules/x/index.js'), true);
  assert.equal(isInstalledFile('/r/packages/ui/src/index.ts'), false);
  assert.equal(isInstalledFile('virtual-module'), false);
});

// Memos, reduced: the barrel re-exports `Button` from an installed package,
// `Card` from the repository and `Badge` from a workspace package that is
// linked into node_modules but lives in the repository.
test('a Rollup build records the exports that come from an installed package', async (t) => {
  const { rollup } = await import('rollup');
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-package-exports-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const scratch = path.join(repo, '.statecraft-live-build', 'ui');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(path.join(scratch, PACKAGE_EXPORTS_FILE), '{"Old":"x"}');
  const write = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), text);
  };
  write('node_modules/@usememos/ui/package.json', '{"name":"@usememos/ui","main":"index.js"}');
  write('node_modules/@usememos/ui/index.js', 'export const Button = 1;\nexport const Input = 2;\n');
  write('packages/badge/package.json', '{"name":"@memos/badge","main":"index.js"}');
  write('packages/badge/index.js', 'export const Badge = 3;\n');
  write('src/Card.js', 'export const Card = 4;\n');
  write('src/barrel.js', "export { Button, Input as Field } from '@usememos/ui';\nexport { Card } from './Card.js';\nexport { Badge } from '@memos/badge';\n");
  write('src/index.js', "export * from './barrel.js';\n");
  // A resolver like Vite's: an installed package resolves to its file in
  // node_modules, a workspace package to its real folder.
  const resolver = {
    name: 'resolve-packages',
    resolveId(source: string) {
      if (source === '@usememos/ui') return path.join(repo, 'node_modules/@usememos/ui/index.js');
      if (source === '@memos/badge') return path.join(repo, 'packages/badge/index.js');
      return null;
    },
  };
  const bundle = await rollup({
    input: path.join(repo, 'src', 'index.js'),
    plugins: [resolver, packageExportsPlugin(scratch)],
    onwarn: () => {},
  });
  await bundle.generate({ format: 'es' });
  await bundle.close();
  const recorded = JSON.parse(readFileSync(path.join(scratch, PACKAGE_EXPORTS_FILE), 'utf8'));
  assert.deepEqual(recorded, { Button: '@usememos/ui', Field: '@usememos/ui' });
});

test('a build with no package exports leaves no file', async (t) => {
  const { rollup } = await import('rollup');
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-package-exports-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(path.join(repo, 'index.js'), 'export const A = 1;\n');
  const bundle = await rollup({ input: path.join(repo, 'index.js'), plugins: [packageExportsPlugin(repo)] });
  await bundle.generate({ format: 'es' });
  await bundle.close();
  assert.equal(existsSync(path.join(repo, PACKAGE_EXPORTS_FILE)), false);
});
