import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rebuildLoopNotice } from '../rebuildLoopText';

const message =
  'Statecraft stopped rebuilding after 5 builds in a row that changed nothing. ' +
  'Each build changed these files, and each change started the next build: `loop-out.txt`.';

test('a stopped rebuild loop in the status gives a notice with the warning text', () => {
  const notice = rebuildLoopNotice({
    warnings: [
      { code: 'css_empty', message: 'The bundle has no CSS.' },
      { code: 'rebuild_loop_stopped', message },
    ],
  });
  assert.deepEqual(notice, { title: 'Changes made during builds no longer start builds', message });
});

test('no notice without the warning', () => {
  assert.equal(rebuildLoopNotice(undefined), null);
  assert.equal(rebuildLoopNotice({}), null);
  assert.equal(rebuildLoopNotice({ warnings: [{ code: 'css_empty', message: 'x' }] }), null);
});
