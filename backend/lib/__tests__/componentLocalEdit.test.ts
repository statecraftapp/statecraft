import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replacedSourcePath } from '../../componentImports';
import { editsToClear, lastChangedAt } from '../../componentEdits';
import { baselineFor } from '../pendingEdits';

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

test('clearing by name keeps the edits that were not named, or changed since the run read them', () => {
  const edit = (componentName: string, changedAt: number) => ({ project: { componentContext: { componentName } }, changedAt });
  const edits = [edit('Badge', 10), edit('Button', 20), edit('Card', 30)];
  const names = (es: typeof edits) => es.map((e) => e.project.componentContext.componentName);
  const some = editsToClear(edits, [{ componentName: 'Button' }, { componentName: 'Card', changedAt: 30 }]);
  assert.deepEqual(names(some.clear), ['Button', 'Card']);
  assert.deepEqual(some.kept, []);
  // A designer changed Card after the run read it at 25.
  const changed = editsToClear(edits, [{ componentName: 'Button', changedAt: 20 }, { componentName: 'Card', changedAt: 25 }]);
  assert.deepEqual(names(changed.clear), ['Button']);
  assert.deepEqual(changed.kept, ['Card']);
  assert.deepEqual(names(editsToClear(edits, undefined).clear), ['Badge', 'Button', 'Card']);
  assert.deepEqual(editsToClear(edits, []).clear, []);
});

test('the baseline is dropped when --source names another file', () => {
  const run = { baseSource: 'export const Button = 1;', componentSourcePath: 'src/Button.tsx' };
  assert.equal(baselineFor(run, 'src/Button.tsx'), 'export const Button = 1;');
  assert.equal(baselineFor(run, 'src/ui/button.tsx'), null);
  assert.equal(baselineFor({ componentSourcePath: 'src/Button.tsx' }, 'src/Button.tsx'), null);
});

test('a component edit changed time is read from its own row, frames included', () => {
  assert.equal(lastChangedAt({ updatedAt: 10 }), 10);
  assert.equal(lastChangedAt({ updatedAt: 10, contentChangedAt: 25 }), 25);
  assert.equal(lastChangedAt({ updatedAt: 30, contentChangedAt: 25 }), 30);
});
