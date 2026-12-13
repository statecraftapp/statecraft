import assert from 'node:assert/strict';
import test from 'node:test';
import { RepoCloneError } from '../repoIngest/git';
import { isSignInCloneError } from '../outbound/runOutboundProcessor';

test('a read-only run asks for a credential only when the host wants a sign-in', () => {
  for (const kind of ['not_found', 'auth_failed', 'forbidden'] as const) {
    assert.equal(isSignInCloneError(new RepoCloneError('refused', kind)), true, kind);
  }
  for (const kind of ['network', 'ref_not_found', 'blocked_host', 'cancelled', 'unknown'] as const) {
    assert.equal(isSignInCloneError(new RepoCloneError('failed', kind)), false, kind);
  }
  assert.equal(isSignInCloneError(new Error('Repository not found')), false);
});
