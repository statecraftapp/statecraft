import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_ANTHROPIC_MODEL, anthropicModelFrom } from '../model.js';

test('the operator setting ANTHROPIC_MODEL names the model', () => {
  assert.equal(anthropicModelFrom({ ANTHROPIC_MODEL: 'claude-sonnet-4-6' }), 'claude-sonnet-4-6');
  assert.equal(anthropicModelFrom({ ANTHROPIC_MODEL: '  claude-sonnet-4-6\n' }), 'claude-sonnet-4-6');
});

test('without ANTHROPIC_MODEL, runs use the default model', () => {
  assert.equal(DEFAULT_ANTHROPIC_MODEL, 'claude-opus-5');
  assert.equal(anthropicModelFrom({}), DEFAULT_ANTHROPIC_MODEL);
  assert.equal(anthropicModelFrom({ ANTHROPIC_MODEL: '   ' }), DEFAULT_ANTHROPIC_MODEL);
});
