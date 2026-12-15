import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogEntryFor } from '../../componentEdits';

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
