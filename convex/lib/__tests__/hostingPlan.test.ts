import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Id } from '../../_generated/dataModel';
import { planHosting } from '../hostingPlan';

const user = 'user1' as Id<'users'>;
const other = 'user2' as Id<'users'>;
const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ _id: id as Id<'designSystems'>, workspaceId: 'ws1', slug: id, createdBy: user, ...extra }) as Parameters<typeof planHosting>[0][number];

test('a design system with a clone is served, and one without is fetched', () => {
  const plan = planHosting([row('a', { manifestPath: 'packages/ui/statecraft.yaml' }), row('b')], new Set(['a']));
  assert.deepEqual(plan.serve, [{ designSystemId: 'a', workspaceId: 'ws1', slug: 'a', manifestPath: 'packages/ui/statecraft.yaml' }]);
  assert.deepEqual(plan.queue, [{ designSystemId: 'b', requestedBy: user }]);
  assert.deepEqual(plan.connected, ['a', 'b']);
});

test('in Local mode the plan is empty, so nothing is cloned, served or queued', () => {
  const plan = planHosting([row('a'), row('b')], new Set(['a']), false);
  assert.deepEqual(plan, { serve: [], queue: [], connected: [] });
});

test('the manifest path defaults to statecraft.yaml', () => {
  assert.equal(planHosting([row('a')], new Set(['a'])).serve[0].manifestPath, 'statecraft.yaml');
});

test('an update already queued, running or failed is not queued again', () => {
  const rows = ['queued', 'running', 'failed', 'done'].map((status) =>
    row(status, { repoUpdate: { status, requestedAtMs: 1, requestedBy: other } }),
  );
  assert.deepEqual(planHosting(rows, new Set()).queue, [{ designSystemId: 'done', requestedBy: other }]);
});

test('built-ins, pull-request previews and temporary copies are not hosted', () => {
  const rows = [
    row('builtin', { builtinKey: 'shadcn' }),
    row('pr', { prReviewRunId: 'run1' }),
    row('preview', { previewOfDesignSystemId: 'a' }),
    row('temp', { isEphemeral: true }),
  ];
  const plan = planHosting(rows, new Set(['builtin', 'pr']));
  assert.deepEqual(plan, { serve: [], queue: [], connected: [] });
});
