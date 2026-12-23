import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as visibility from '../designSystemVisibility';

type Row = {
  id: string;
  createdAt?: number;
  installedFromBuiltinKey?: string;
  prReviewRunId?: string;
  previewOfDesignSystemId?: string;
};

const choices = (rows: Row[], currentId: string): string[] => {
  const fn = (visibility as Record<string, unknown>).newProjectDesignSystemChoices as
    | ((rows: Row[], currentId: string) => Row[])
    | undefined;
  assert.ok(fn, 'newProjectDesignSystemChoices is exported');
  return fn(rows, currentId).map((r) => r.id);
};

test('the new-project window lists copies of former built-in design systems', () => {
  const rows: Row[] = [
    { id: 'plain', createdAt: 3, installedFromBuiltinKey: 'plain-html' },
    { id: 'grommet', createdAt: 1, installedFromBuiltinKey: 'grommet' },
    { id: 'mine', createdAt: 2 },
  ];
  assert.deepEqual(choices(rows, 'plain'), ['grommet', 'mine']);
});

test('the new-project window leaves out the current design system and internal rows', () => {
  const rows: Row[] = [
    { id: 'plain', createdAt: 1, installedFromBuiltinKey: 'plain-html' },
    { id: 'pr', createdAt: 2, prReviewRunId: 'run1' },
    { id: 'preview', createdAt: 3, previewOfDesignSystemId: 'mine' },
  ];
  assert.deepEqual(choices(rows, 'plain'), []);
});
