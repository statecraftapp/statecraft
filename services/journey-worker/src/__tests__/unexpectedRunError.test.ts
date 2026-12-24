import assert from 'node:assert/strict';
import test from 'node:test';
import { unexpectedRunErrorMessage } from '../errors.js';
import { LocalAgentStoppedError } from '../localAgentBridge.js';

test('a coding agent that stopped is reported in its own words, with no class name', () => {
  const ended = unexpectedRunErrorMessage('proposal', new LocalAgentStoppedError('Claude Code stopped: not signed in'));
  assert.deepEqual(ended, { phase: 'agent_stopped', message: 'Claude Code stopped: not signed in' });
});

test('any other error keeps the worker error message', () => {
  const ended = unexpectedRunErrorMessage('export', new TypeError('x is undefined'));
  assert.equal(ended.phase, 'worker_error');
  assert.equal(ended.message, 'The export worker hit an unexpected error: TypeError: x is undefined');
});
