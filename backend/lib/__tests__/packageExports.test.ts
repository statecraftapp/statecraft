import assert from 'node:assert/strict';
import { test } from 'node:test';
import { componentPackage } from '../packageExports';

test('a component re-exported from an installed package names that package', () => {
  const exports = [{ name: 'Button', package: '@usememos/ui' }];
  assert.equal(componentPackage(exports, 'Button'), '@usememos/ui');
  assert.equal(componentPackage(exports, 'Button.Group'), '@usememos/ui');
  // The repository's own component, and a row with no record, can be edited.
  assert.equal(componentPackage(exports, 'ConfirmDialog'), undefined);
  assert.equal(componentPackage(undefined, 'Button'), undefined);
});
