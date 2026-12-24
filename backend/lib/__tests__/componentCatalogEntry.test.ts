import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogEntryFor, recordedComponentSourcePath } from '../../componentEdits';
import { sourcePathText } from '../pendingEdits';

test('the server picks the entry by name, as the CLI does, when a label equals another name', () => {
  const components = [
    { label: 'Card', tagName: 'Panel', snippet: '<Panel />' },
    { label: 'Plain card', tagName: 'Card', snippet: '<Card />' },
  ];
  assert.equal(catalogEntryFor(components, 'Card')?.snippet, '<Card />');
  assert.equal(catalogEntryFor(components, 'Plain card'), undefined);
});

test('entries that share a name give the first one', () => {
  const components = [
    { label: 'Button', tagName: 'Button', snippet: '<Button>Save</Button>' },
    { label: 'Icon button', tagName: 'Button', snippet: '<Button icon="x" />' },
  ];
  assert.equal(catalogEntryFor(components, 'Button')?.label, 'Button');
});

test('the source path comes from the YAML, and is empty when the YAML does not name one', () => {
  const yaml = [
    'build:',
    '  entrySource: |',
    "    export { Button } from './src/components/Button';",
    "    export { default as Logo } from '@/components/Logo.vue';",
  ].join('\n');
  assert.equal(recordedComponentSourcePath(yaml, 'Button'), 'src/components/Button');
  assert.equal(recordedComponentSourcePath(yaml, 'Logo'), '@/components/Logo.vue');
  // No made-up `src/components/Card.tsx`.
  assert.equal(recordedComponentSourcePath(yaml, 'Card'), '');
  assert.equal(recordedComponentSourcePath('build:\n  entry: src/index.ts\n', 'Button'), '');
  assert.equal(recordedComponentSourcePath(undefined, 'Button'), '');
  assert.equal(sourcePathText(''), 'source file not recorded: find it by the component name');
  assert.equal(sourcePathText('src/Button.tsx'), '`src/Button.tsx`');
});
