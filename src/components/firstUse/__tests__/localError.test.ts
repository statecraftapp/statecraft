import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translateLocalError } from '../../../utils/errorMessages';

test('an error from the local server shows its own text', () => {
  const err = translateLocalError(
    new Error('This server cannot use SSH addresses. Give the https address, for example https://github.com/acme/ui.'),
    'Could not start coding agent',
  );
  assert.equal(err.title, 'Could not start coding agent');
  assert.match(err.message, /cannot use SSH addresses/);
});

test('an error the desktop app sends as text shows that text', () => {
  const err = translateLocalError('Give the full address, for example https://github.com/acme/ui.', 'Could not start coding agent');
  assert.match(err.message, /Give the full address/);
});

test('an error with no text asks the user to try again', () => {
  assert.equal(translateLocalError(new Error('  '), 'Could not start coding agent').message, 'Try again.');
});

test('a known error keeps its usual wording', () => {
  assert.equal(translateLocalError(new Error('Not authenticated'), 'Could not start coding agent').code, 'UNAUTHENTICATED');
});
