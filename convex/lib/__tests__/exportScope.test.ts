import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Doc, Id } from '../../_generated/dataModel';
import { exportScopeFor } from '../pendingEdits';

const projectId = 'p1' as Id<'projects'>;
const designSystemId = 'ds1' as Id<'designSystems'>;
const componentProject = {
  _id: projectId,
  source: 'component-import',
  componentContext: { designSystemId, componentName: 'Button', componentSourcePath: 'src/ui/button.tsx' },
} as Pick<Doc<'projects'>, '_id' | 'source' | 'componentContext'>;

test('a component project always hands off as a change to that 1 component', () => {
  for (const exportUnit of ['feature', 'single', 'component'] as const) {
    assert.deepEqual(exportScopeFor(componentProject, { exportUnit, selectedStateIds: ['s1'] }), {
      exportUnit: 'component',
      component: {
        designSystemId,
        coveredComponents: [{ projectId, componentName: 'Button' }],
      },
    });
  }
});

test('any other project keeps the unit and states the caller sent', () => {
  const journey = { _id: projectId, source: undefined, componentContext: undefined } as Pick<
    Doc<'projects'>,
    '_id' | 'source' | 'componentContext'
  >;
  assert.deepEqual(exportScopeFor(journey, { exportUnit: 'single', selectedStateIds: ['s1'] }), {
    exportUnit: 'single',
    selectedStateIds: ['s1'],
  });
});
