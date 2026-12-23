import assert from 'node:assert/strict';
import { test } from 'node:test';
import { yamlIsLiveSource } from '../liveSource';

test('a live source is recognised in every YAML style', () => {
  for (const source of [
    'source:\n  live: true',
    'source:\n  live: true # built from this repository',
    'source: { live: true }',
    'source: {live: true} # built from this repository',
    'source: {\n  live: true\n}',
    'source:\n  { live: true }',
    'source:\n  "live": true',
    'source:\r\n  live: true\r',
    'source:\n  live: true\n  deps: { react: "^18" }',
  ])
    assert.equal(yamlIsLiveSource(`name: Acme\n${source}\nscope: []\n`), true, source);
});

test('the start and end of the file do not change the answer', () => {
  assert.equal(yamlIsLiveSource('\uFEFFsource: { live: true }\nscope: []\n'), true);
  assert.equal(yamlIsLiveSource('---\nsource:\n  live: true\n---\n'), true);
  assert.equal(yamlIsLiveSource('---\nsource:\n  live: true\n...\n'), true);
  assert.equal(yamlIsLiveSource('"name": Acme\n"source": { live: true }\n'), true);
});

test('other sources are not live', () => {
  for (const source of [
    'source: { none: true }',
    'source: { live: false }',
    'source:\n  npm: foo',
    'source:',
    'source: live',
    'source: { live: true',
    'source:\n  kind: live',
    'source: { kind: live }',
    'source: { live: true, npm: foo }',
  ])
    assert.equal(yamlIsLiveSource(`name: Acme\n${source}\nfeatures:\n  live: true\n`), false, source);
  assert.equal(yamlIsLiveSource('name: Acme\nfeatures: { live: true }\n'), false);
  assert.equal(yamlIsLiveSource('name: Acme\nfeatures:\n  source: { live: true }\n'), false);
  assert.equal(yamlIsLiveSource(''), false);
});

test('a mistake elsewhere in the file does not change the answer', () => {
  assert.equal(yamlIsLiveSource('name: [Acme\nsource: { live: true }\nscope: [\n'), true);
  assert.equal(yamlIsLiveSource('name: [Acme\nsource:\n  live: true\n_x: [\n'), true);
  assert.equal(yamlIsLiveSource('name: [Acme\nsource:\n  live: true\n"scope": [\n'), true);
  assert.equal(yamlIsLiveSource('name: [Acme\nsource:\n  live: true\n# a comment\n  # another\nscope: [\n'), true);
});
