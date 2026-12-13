import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';

import { backfillStatePids } from '../backfillPids';
import { getMeta, getStates } from '../yjsSchema';

function docWith(framework: 'react' | 'vue' | undefined, code: string): Y.Doc {
  const ydoc = new Y.Doc();
  if (framework) getMeta(ydoc).set('framework', framework);
  const state = new Y.Map<unknown>();
  state.set('id', 's1');
  state.set('code', new Y.Text(code));
  getStates(ydoc).push([state]);
  return ydoc;
}

const codeOf = (ydoc: Y.Doc) => (getStates(ydoc).get(0).get('code') as Y.Text).toString();

const VUE = '<template>\n<div style="padding: 24px">\n  <Card>Saved</Card>\n</div>\n</template>\n';

test('a Vue project gets pids on the elements inside <template>, never on <template>', () => {
  const ydoc = docWith('vue', VUE);
  assert.equal(backfillStatePids(ydoc, 'test'), true);
  const code = codeOf(ydoc);
  assert.match(code, /^<template>\n<div data-pid="[^"]+" style="padding: 24px">/);
  assert.match(code, /<Card data-pid="[^"]+">Saved<\/Card>/);
});

test('a pid already on a Vue <template> is removed and the first element keeps its own', () => {
  const ydoc = docWith('vue', '<template data-pid="9f56733477bf">\n<div data-pid="3e1cd8dc2451">x</div>\n</template>\n');
  backfillStatePids(ydoc, 'test');
  assert.equal(codeOf(ydoc), '<template>\n<div data-pid="3e1cd8dc2451">x</div>\n</template>\n');
});

test('a React project still gets a pid on its root element', () => {
  const ydoc = docWith('react', '<div><span>x</span></div>');
  backfillStatePids(ydoc, 'test');
  assert.match(codeOf(ydoc), /^<div data-pid="[^"]+"><span data-pid="[^"]+">x<\/span><\/div>$/);
});

test('a doc with no states yet is left for a later run', () => {
  assert.equal(backfillStatePids(new Y.Doc(), 'test'), false);
});
