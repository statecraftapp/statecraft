import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAlias, viteAliases, webpackAliases } from '../aliases';

const aliases = [{ name: '@medusajs/ui', target: '/repo/packages/design-system/ui/src' }];

test('an alias matches the name and paths under it, not longer names', () => {
  assert.equal(applyAlias(aliases, '@medusajs/ui'), '/repo/packages/design-system/ui/src');
  assert.equal(applyAlias(aliases, '@medusajs/ui/button'), '/repo/packages/design-system/ui/src/button');
  assert.equal(applyAlias(aliases, '@medusajs/ui-preset'), null);
});

test('Vite aliases come before the repo’s, in either of its forms', () => {
  const fromObject = viteAliases(aliases, { '@': '/repo/src' }) as { find: RegExp | string; replacement: string }[];
  assert.equal(fromObject.length, 2);
  assert.ok(fromObject[0].find instanceof RegExp && fromObject[0].find.test('@medusajs/ui/button'));
  assert.ok(!(fromObject[0].find as RegExp).test('@medusajs/ui-preset'));
  assert.deepEqual(fromObject[1], { find: '@', replacement: '/repo/src' });
  const fromList = viteAliases(aliases, [{ find: '~', replacement: '/repo' }]) as unknown[];
  assert.equal(fromList.length, 2);
  assert.equal(viteAliases([], 'unchanged'), 'unchanged');
});

test('webpack aliases override the repo’s', () => {
  assert.deepEqual(webpackAliases(aliases, { '@medusajs/ui': '/repo/dist', x: '/x' }), {
    '@medusajs/ui': '/repo/packages/design-system/ui/src',
    x: '/x',
  });
});
