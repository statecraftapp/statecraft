import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { healthStatusToWrite, parseValidatorOutput, type ValidatorResult } from '../dsHealth';

const pass: ValidatorResult = { ok: true, phase: 'none', errors: [] };
const fail: ValidatorResult = {
  ok: false,
  phase: 'yaml',
  errors: [{ path: 'scope', message: 'Missing export Button', hintTitle: 'Check the export' }],
};
const plain = { previousOk: null, live: false, hasPublishedBundle: false };

test('a first verdict is written with the server-health source', () => {
  const status = healthStatusToWrite(plain, fail, 1_000);
  assert.deepEqual(status, {
    ok: false,
    phase: 'yaml',
    errors: [{ path: 'scope', message: 'Missing export Button', hintTitle: 'Check the export' }],
    checkedAt: 1_000,
    source: 'server-health',
  });
});

test('an unchanged verdict is not written again', () => {
  assert.equal(healthStatusToWrite({ ...plain, previousOk: true }, pass, 1_000), null);
  assert.equal(healthStatusToWrite({ ...plain, previousOk: false }, fail, 1_000), null);
});

test('a changed verdict is written', () => {
  assert.equal(healthStatusToWrite({ ...plain, previousOk: true }, fail, 1_000)?.ok, false);
  assert.equal(healthStatusToWrite({ ...plain, previousOk: false }, pass, 1_000)?.ok, true);
});

test('a validator that could not run leaves the status alone', () => {
  assert.equal(healthStatusToWrite(plain, null, 1_000), null);
});

test('a live source that never published keeps its failure', () => {
  const live = { previousOk: false, live: true, hasPublishedBundle: false };
  assert.equal(healthStatusToWrite(live, pass, 1_000), null);
  assert.equal(healthStatusToWrite({ ...live, hasPublishedBundle: true }, pass, 1_000)?.ok, true);
});

test('validator output is read from the last JSON line', () => {
  const out = 'loading\n{"ok":false,"phase":"yaml","errors":[{"path":"a","message":"b"}]}\n';
  assert.deepEqual(parseValidatorOutput(1, out), {
    ok: false,
    phase: 'yaml',
    errors: [{ path: 'a', message: 'b' }],
  });
  assert.equal(parseValidatorOutput(0, '{"ok":true,"phase":"none","errors":[]}')?.ok, true);
});

test('an infra failure or unreadable output gives null', () => {
  assert.equal(parseValidatorOutput(2, '{"ok":true,"phase":"none","errors":[]}'), null);
  assert.equal(parseValidatorOutput(null, ''), null);
  assert.equal(parseValidatorOutput(0, 'not json'), null);
  assert.equal(parseValidatorOutput(0, '{"ok":true}'), null);
});

test('the validator files the worker spawns exist', () => {
  for (const rel of [
    '../../../../daemon/core/src/validator_embedded/validator.mjs',
    '../../../../scripts/validate-ds-loader.mjs',
  ]) {
    assert.ok(existsSync(fileURLToPath(new URL(rel, import.meta.url))), rel);
  }
});
