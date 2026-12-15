import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replacedSourcePath } from '../../componentImports';
import { editsNamed } from '../../componentEdits';

const context = { designSystemId: 'ds', componentName: 'Button', componentSourcePath: '@/components/ui/button' };

test('--source replaces the stored path of an existing edit', () => {
  assert.deepEqual(replacedSourcePath(context, 'src/components/ui/button.tsx', true), {
    ...context,
    componentSourcePath: 'src/components/ui/button.tsx',
  });
});

test('an existing edit keeps its path without --source, or when the path is the same', () => {
  assert.equal(replacedSourcePath(context, 'src/components/ui/button.tsx', false), null);
  assert.equal(replacedSourcePath(context, '@/components/ui/button', true), null);
  assert.equal(replacedSourcePath(undefined, 'src/x.tsx', true), null);
});

test('clearing by name keeps the edits that were not named', () => {
  const projects = ['Badge', 'Button', 'Card'].map((componentName) => ({ componentContext: { componentName } }));
  const names = (ps: typeof projects) => ps.map((p) => p.componentContext.componentName);
  assert.deepEqual(names(editsNamed(projects, ['Button', 'Card'])), ['Button', 'Card']);
  assert.deepEqual(names(editsNamed(projects, undefined)), ['Badge', 'Button', 'Card']);
  assert.deepEqual(names(editsNamed(projects, [])), []);
});
