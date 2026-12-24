import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Doc } from '../../_generated/dataModel';
import { daemonRow } from '../../designSystems';

// The daemon compares a build's record of npm components with this field.
// Without it, every build of a design system with npm components publishes.
test('the row the daemon reads carries the record of npm components', () => {
  const row = {
    _id: 'ds1',
    _creationTime: 1,
    workspaceId: 'ws1',
    name: 'Memos',
    slug: 'memos-web',
    updatedAt: 2,
    packageExports: [{ name: 'Button', package: '@usememos/ui' }],
  } as unknown as Doc<'designSystems'>;
  const out = daemonRow(row, 'name: Memos\n');
  assert.deepEqual(out.packageExports, [{ name: 'Button', package: '@usememos/ui' }]);
  assert.equal(out.yaml, 'name: Memos\n');
});
