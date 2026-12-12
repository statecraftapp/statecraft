import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { turbopackRules } from '../adapters/nextjs';

// Resolves any loader name to a made-up path, so no loader packages are needed.
const fakeRequire = Object.assign(createRequire(import.meta.url), {
  resolve: (id: string) => `/repo/node_modules/${id}/index.js`,
}) as NodeRequire;

test('a rule that keeps the file type runs before Next.js loaders', () => {
  const { rules, notes } = turbopackRules({ '*.css': { loaders: ['@tailwindcss/turbopack'], as: '*.css' } }, fakeRequire);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].enforce, 'pre');
  assert.deepEqual(rules[0].use, [{ loader: '/repo/node_modules/@tailwindcss/turbopack/index.js' }]);
  assert.ok(rules[0].test.test('/repo/src/app/globals.css'));
  assert.ok(!rules[0].test.test('/repo/src/app/globals.css.map'));
  assert.match(notes[0], /Ran the `turbopack.rules` entry for `\*.css`/);
});

test('loader options and the short array form are kept', () => {
  const { rules } = turbopackRules({ '*.module.scss': [{ loader: 'x-loader', options: { a: 1 } }] }, fakeRequire);
  assert.deepEqual(rules[0].use, [{ loader: '/repo/node_modules/x-loader/index.js', options: { a: 1 } }]);
  assert.ok(rules[0].test.test('/repo/a.module.scss'));
  assert.ok(!rules[0].test.test('/repo/a.scss'));
});

test('rules that change the file type or have a condition are left out with a note', () => {
  const { rules, notes } = turbopackRules(
    {
      '*.svg': { loaders: ['@svgr/webpack'], as: '*.js' },
      '*.md': { loaders: ['md-loader'], condition: { path: 'docs' } },
    },
    fakeRequire,
  );
  assert.equal(rules.length, 0);
  assert.equal(notes.length, 2);
  assert.match(notes[0], /change a file's type/);
  assert.match(notes[1], /condition/);
});

test('no rules gives nothing', () => {
  assert.deepEqual(turbopackRules(undefined, fakeRequire), { rules: [], notes: [] });
});

test('turbopack.resolveAlias and resolveExtensions become webpack resolve options', async () => {
  const { turbopackResolve } = await import('../adapters/nextjs');
  const out = turbopackResolve(
    {
      resolveAlias: {
        underscore: 'lodash',
        brand: './src/brand.ts',
        mocha: { browser: 'mocha/browser-esm-build.js', default: 'mocha' },
        fs: { node: 'fs' },
        canvas: false,
        '@/*': './src/*',
      },
      resolveExtensions: ['.mdx', '.tsx', '.ts', '.js'],
    },
    '/app',
  );
  assert.deepEqual(out.alias, {
    underscore: 'lodash',
    brand: '/app/src/brand.ts',
    mocha: 'mocha/browser-esm-build.js',
    canvas: false,
  });
  assert.deepEqual(out.extensions, ['.mdx', '.tsx', '.ts', '.js']);
  assert.ok(out.notes.some((n) => n.includes('`@/*`')));
  assert.ok(out.notes.some((n) => n.includes('`fs`')));
});
