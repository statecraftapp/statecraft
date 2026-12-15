import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replacedSourcePath } from '../../componentImports';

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
