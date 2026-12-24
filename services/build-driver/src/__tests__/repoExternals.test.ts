import assert from 'node:assert/strict';
import test from 'node:test';
import { externalsError, listsExternal, unresolvedImports } from '../repoExternals';

test('finds unresolved imports in webpack and Vite wording', () => {
  assert.deepEqual(unresolvedImports("Module not found: Error: Can't resolve 'pgadmin.browser.endpoints' in '/x'"), ['pgadmin.browser.endpoints']);
  assert.deepEqual(unresolvedImports('Rolldown failed to resolve import "async_hooks" from "a.ts"'), ['async_hooks']);
});

test('reads the repo externals in each form', () => {
  assert.ok(listsExternal(['translations', 'pgadmin.browser.endpoints'], 'translations'));
  assert.ok(listsExternal({ async_hooks: 'async_hooks' }, 'async_hooks'));
  assert.ok(listsExternal(/^node:/, 'node:fs'));
  assert.ok(listsExternal((id: string) => id === 'vue', 'vue', true));
  assert.ok(!listsExternal((id: string) => id === 'vue', 'vue'));
  assert.ok(!listsExternal(['react'], 'translations'));
});

test('a module the repo lists as external gets the aliases suggestion', () => {
  const err = externalsError("Can't resolve 'async_hooks' in '/repo/src'", { async_hooks: 'async_hooks' });
  assert.ok(err);
  assert.match(err.suggestion ?? '', /aliases/);
  assert.equal(externalsError("Can't resolve 'lodash' in '/repo/src'", { async_hooks: 'async_hooks' }), null);
});
