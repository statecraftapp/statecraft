import assert from 'node:assert/strict';
import test from 'node:test';
import { componentTarget } from '../componentTarget';

test('the Edit action searches for the component name and shows the label', () => {
  assert.deepEqual(componentTarget({ tagName: 'AuthNotice', label: 'Auth notice' }), {
    name: 'AuthNotice',
    label: 'Auth notice',
  });
});

test('a component with no label shows its name', () => {
  assert.deepEqual(componentTarget({ tagName: 'Button', label: '' }), { name: 'Button', label: 'Button' });
});
