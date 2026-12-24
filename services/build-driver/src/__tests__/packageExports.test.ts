import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { takeWarnings } from '../failure';
import {
  findPackageExports,
  installedPackageName,
  isInstalledFile,
  packageName,
  PACKAGE_EXPORTS_FILE,
  packageExportsPlugin,
  parserLanguage,
  reExports,
  writeWebpackPackageExports,
} from '../packageExports';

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

test('the package name comes from the nearest package.json with a name', (t) => {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-package-name-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const pkg = path.join(repo, 'node_modules/.pnpm/ui@1/node_modules/@acme/ui');
  mkdirSync(path.join(pkg, 'dist/esm'), { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), '{"name":"@acme/ui"}');
  writeFileSync(path.join(pkg, 'dist/esm/package.json'), '{"type":"module"}');
  writeFileSync(path.join(pkg, 'dist/esm/index.js'), '');
  assert.equal(installedPackageName(path.join(pkg, 'dist/esm/index.js')), '@acme/ui');
  // With no name in any package.json, the folder after node_modules.
  const bare = path.join(repo, 'node_modules/@acme/icons');
  mkdirSync(bare, { recursive: true });
  writeFileSync(path.join(bare, 'index.js'), '');
  assert.equal(installedPackageName(path.join(bare, 'index.js')), '@acme/icons');
});

test('the parser language comes from the file extension', () => {
  assert.equal(parserLanguage('/r/src/Button.tsx'), 'tsx');
  assert.equal(parserLanguage('/r/src/index.mts?v=1'), 'ts');
  assert.equal(parserLanguage('/r/src/index.mjs'), 'js');
  // A `.js` file can hold JSX when the project says so.
  assert.equal(parserLanguage('/r/src/barrel.js'), 'jsx');
  assert.equal(parserLanguage('/r/src/Button.vue'), undefined);
});

test('re-exports are read from the syntax tree, and type-only exports are left out', async () => {
  const { parseAst } = await import('rollup/parseAst');
  const program = parseAst(
    [
      "import Logo from 'pkg';",
      "import * as Icons from 'icons';",
      "import { Chip as Tag } from 'pkg';",
      "export { Button, Input as Field } from 'pkg';",
      "export { default as Mark } from 'pkg';",
      'export { Logo, Icons, Tag };',
      "export * from './local';",
      "export * as UI from 'pkg';",
      'export const Own = 1;',
    ].join('\n'),
  ) as unknown as Parameters<typeof reExports>[0];
  assert.deepEqual(reExports(program), [
    { source: 'pkg', imported: 'Button', exported: 'Button' },
    { source: 'pkg', imported: 'Input', exported: 'Field' },
    { source: 'pkg', imported: 'default', exported: 'Mark' },
    { source: 'pkg', imported: 'default', exported: 'Logo' },
    { source: 'icons', imported: '*', exported: 'Icons' },
    { source: 'pkg', imported: 'Chip', exported: 'Tag' },
    { source: './local', imported: '*', exported: undefined },
    { source: 'pkg', imported: '*', exported: 'UI' },
  ]);
  // TypeScript's type-only forms, in the shape Rolldown's parser gives.
  const typed = {
    type: 'Program',
    body: [
      { type: 'ImportDeclaration', importKind: 'type', source: { value: 'pkg' }, specifiers: [{ type: 'ImportSpecifier', local: { name: 'Props' }, imported: { name: 'Props' } }] },
      { type: 'ExportNamedDeclaration', exportKind: 'value', source: null, specifiers: [{ type: 'ExportSpecifier', exportKind: 'value', local: { name: 'Props' }, exported: { name: 'Props' } }] },
      { type: 'ExportNamedDeclaration', exportKind: 'type', source: { value: 'pkg' }, specifiers: [{ type: 'ExportSpecifier', local: { name: 'A' }, exported: { name: 'A' } }] },
      { type: 'ExportNamedDeclaration', exportKind: 'value', source: { value: 'pkg' }, specifiers: [{ type: 'ExportSpecifier', exportKind: 'type', local: { name: 'B' }, exported: { name: 'B' } }] },
      { type: 'ExportAllDeclaration', exportKind: 'type', source: { value: 'pkg' }, exported: null },
    ],
  };
  assert.deepEqual(reExports(typed), []);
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
  write(
    'node_modules/@usememos/ui/index.js',
    'export const Button = 1;\nexport const Input = 2;\nexport const Chip = 5;\nexport default function Logo() {}\n',
  );
  write('packages/badge/package.json', '{"name":"@memos/badge","main":"index.js"}');
  write('packages/badge/index.js', 'export const Badge = 3;\n');
  // The workspace package is linked into node_modules, as npm, pnpm and
  // Yarn do. The resolver keeps the link, as Vite does with `preserveSymlinks`.
  mkdirSync(path.join(repo, 'node_modules/@memos'), { recursive: true });
  symlinkSync(path.join(repo, 'packages/badge'), path.join(repo, 'node_modules/@memos/badge'));
  write('src/Card.js', 'export const Card = 4;\n');
  // A rename through a local module: `Pill` here is `Chip` in the package.
  write('src/inner.js', "export { Chip as Pill } from '@usememos/ui';\n");
  // One module that passes the same name on under 2 names.
  write('src/reexp.js', "export { Chip } from '@usememos/ui';\n");
  write(
    'src/barrel.js',
    [
      "import Logo from '@usememos/ui';",
      "export { Button, Input as Field } from '@usememos/ui';",
      "export { Card } from './Card.js';",
      "export { Badge } from '@memos/badge';",
      "export { Pill as Tag } from './inner.js';",
      "export { default as Mark } from '@usememos/ui';",
      'export { Logo };',
      "export * as UI from '@usememos/ui';",
      "export { Chip as Chip1 } from './reexp.js';",
      "export { Chip as Chip2 } from './reexp.js';",
    ].join('\n'),
  );
  // Statecraft's own peer file, a second entry that re-exports a package.
  write('node_modules/react/package.json', '{"name":"react","main":"index.js"}');
  write('node_modules/react/index.js', 'export const Activity = 1;\nexport const Component = 2;\n');
  write('.statecraft-live-build/ui/peers/react.js', "export { Activity, Component } from 'react';\n");
  write('src/index.js', "export * from './barrel.js';\n");
  const resolver = {
    name: 'resolve-packages',
    resolveId(source: string) {
      if (source === '@usememos/ui') return path.join(repo, 'node_modules/@usememos/ui/index.js');
      if (source === '@memos/badge') return path.join(repo, 'node_modules/@memos/badge/index.js');
      if (source === 'react') return path.join(repo, 'node_modules/react/index.js');
      return null;
    },
  };
  const entryFile = path.join(repo, 'src', 'index.js');
  const bundle = await rollup({
    input: { bundle: entryFile, 'peers/react': path.join(scratch, 'peers/react.js') },
    plugins: [resolver, packageExportsPlugin(scratch, repo, entryFile)],
    onwarn: () => {},
  });
  await bundle.generate({ format: 'es' });
  await bundle.close();
  const recorded = JSON.parse(readFileSync(path.join(scratch, PACKAGE_EXPORTS_FILE), 'utf8'));
  assert.deepEqual(recorded, {
    Button: '@usememos/ui',
    Field: '@usememos/ui',
    Tag: '@usememos/ui',
    Mark: '@usememos/ui',
    Logo: '@usememos/ui',
    UI: '@usememos/ui',
    Chip1: '@usememos/ui',
    Chip2: '@usememos/ui',
  });
});

// Rolldown, as in Vite 8 and tsdown, has no `exportedBindings`, and reading
// `ast` throws. The exports are read with the bundler's own parser, told the
// language of the file.
test('a context with no syntax tree is read with its parser, in the language of the file', async (t) => {
  const { parseAst } = await import('rollup/parseAst');
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-package-exports-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'node_modules/@x/ui'), { recursive: true });
  writeFileSync(path.join(repo, 'node_modules/@x/ui/package.json'), '{"name":"@x/ui"}');
  writeFileSync(path.join(repo, 'node_modules/@x/ui/index.js'), '');
  const files: Record<string, string> = {
    [path.join(repo, 'src/index.ts')]: "export { Button } from '@x/ui';\nexport * from './more.vue';\n",
    [path.join(repo, 'src/more.vue')]: 'not javascript',
  };
  const languages: unknown[] = [];
  const ctx = {
    getModuleIds: () => Object.keys(files),
    getModuleInfo: (id: string) => ({
      isEntry: id.endsWith('index.ts'),
      code: files[id],
      get ast(): unknown {
        throw new Error('UNSUPPORTED: ModuleInfo#ast');
      },
    }),
    resolve: async (source: string) =>
      source === '@x/ui' ? { id: path.join(repo, 'node_modules/@x/ui/index.js') } : { id: path.join(repo, 'src/more.vue') },
    parse: (code: string, options?: Record<string, unknown>) => {
      languages.push(options?.lang);
      return parseAst(code);
    },
  };
  const result = await findPackageExports(ctx);
  assert.deepEqual(result.found, { Button: '@x/ui' });
  assert.deepEqual(languages, ['ts', undefined]);
  assert.equal(result.unread.length, 1);
  assert.equal(result.unread[0]!.id, path.join(repo, 'src/more.vue'));

  // The plugin names the file it could not read in a warning.
  takeWarnings();
  const scratch = path.join(repo, 'scratch');
  mkdirSync(scratch);
  await packageExportsPlugin(scratch, repo).buildEnd.call(ctx);
  const warnings = takeWarnings();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]!.code, 'package_exports_unread');
  assert.match(warnings[0]!.message, /could not read the exports of src\/more\.vue \(/);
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

test('local declarations and local re-exports shadow star re-exports of vendor barrels', async (t) => {
  const { rollup } = await import('rollup');
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-package-shadow-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const scratch = path.join(repo, 'scratch');
  mkdirSync(path.join(repo, 'node_modules/@acme/ui'), { recursive: true });
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(scratch, { recursive: true });
  writeFileSync(path.join(repo, 'node_modules/@acme/ui/package.json'), '{"name":"@acme/ui"}');
  writeFileSync(
    path.join(repo, 'node_modules/@acme/ui/index.js'),
    'export const Button = 1;\nexport const Card = 2;\nexport const Input = 3;\n',
  );
  writeFileSync(
    path.join(repo, 'src/vendor.js'),
    "export { Button, Card, Input } from '@acme/ui';\n",
  );
  writeFileSync(path.join(repo, 'src/LocalCard.js'), 'export const Card = "local";\n');
  writeFileSync(
    path.join(repo, 'src/index.js'),
    [
      "export * from './vendor.js';",
      'export function Button() { return "local"; }',
      "export { Card } from './LocalCard.js';",
    ].join('\n'),
  );
  const resolver = {
    name: 'resolve-acme',
    resolveId(source: string) {
      if (source === '@acme/ui') return path.join(repo, 'node_modules/@acme/ui/index.js');
      return null;
    },
  };
  const entry = path.join(repo, 'src/index.js');
  const bundle = await rollup({
    input: entry,
    plugins: [resolver, packageExportsPlugin(scratch, repo, entry)],
    onwarn: () => {},
  });
  await bundle.generate({ format: 'es' });
  await bundle.close();
  const recorded = JSON.parse(readFileSync(path.join(scratch, PACKAGE_EXPORTS_FILE), 'utf8'));
  assert.deepEqual(recorded, { Input: '@acme/ui' });
});

test('writeWebpackPackageExports records npm re-exports from moduleGraph and ignores local and internal exports', () => {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-wp-pkg-exports-')));
  const scratch = path.join(repo, '.scratch');
  mkdirSync(path.join(repo, 'node_modules/@umami/react-zen'), { recursive: true });
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(scratch, { recursive: true });
  const zenFile = path.join(repo, 'node_modules/@umami/react-zen/index.js');
  const localFile = path.join(repo, 'src/MetricCard.tsx');
  writeFileSync(path.join(repo, 'node_modules/@umami/react-zen/package.json'), JSON.stringify({ name: '@umami/react-zen' }));
  writeFileSync(zenFile, 'export const Button = 1;');
  writeFileSync(localFile, 'export const MetricCard = 2;');

  const entryDep = {};
  const entryMod = {};
  const stats = {
    compilation: {
      entries: new Map([['bundle', { dependencies: [entryDep] }]]),
      moduleGraph: {
        getModule: (d: unknown) => (d === entryDep ? entryMod : null),
        getExportsInfo: (m: unknown) =>
          m === entryMod
            ? {
                exports: [
                  { name: 'Button', getTarget: () => ({ module: { resource: zenFile } }) },
                  { name: 'MetricCard', getTarget: () => ({ module: { resource: localFile } }) },
                  { name: '__statecraft_frame', getTarget: () => ({ module: { resource: zenFile } }) },
                ],
              }
            : null,
      },
    },
  };

  const found = writeWebpackPackageExports(stats, scratch);
  assert.deepEqual(found, { Button: '@umami/react-zen' });
  assert.deepEqual(JSON.parse(readFileSync(path.join(scratch, PACKAGE_EXPORTS_FILE), 'utf8')), {
    Button: '@umami/react-zen',
  });
});
