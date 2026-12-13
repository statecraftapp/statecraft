import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

test('a local error that says something was not found keeps its own text', () => {
  const text =
    'Claude Code CLI executable was not found on this machine. Install `claude` first, then try again.';
  const err = translateLocalError(new Error(text), 'Could not start coding agent');
  assert.equal(err.title, 'Could not start coding agent');
  assert.equal(err.message, text);
});

test('a known error keeps its usual wording', () => {
  assert.equal(translateLocalError(new Error('Not authenticated'), 'Could not start coding agent').code, 'UNAUTHENTICATED');
});

test('every form that starts a local coding agent shows the server’s error text', () => {
  const forms = [
    '../AddDesignSystem.tsx',
    '../../dsImport/LocalAgentDsImportForm.tsx',
    '../../journeyImport/LocalAgentJourneyImportForm.tsx',
  ];
  for (const form of forms) {
    const source = readFileSync(fileURLToPath(new URL(form, import.meta.url)), 'utf8');
    assert.match(source, /translateLocalError\(/, `${form} must use translateLocalError`);
    assert.doesNotMatch(
      source,
      /handleError\([^\n]*'Could not start coding agent'/,
      `${form} hides the server's text behind a general message`,
    );
  }
});
