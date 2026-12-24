import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, useState } from 'react';
import { renderToString } from 'react-dom/server';
import { BackendProvider, useAction, useMutation } from '../react';
import { anyApi } from '../server';

test('useMutation and useAction return the same function on every render', async () => {
  const called: unknown[] = [];
  const record = async (ref: unknown) => void called.push(ref);
  const client = { mutation: record, action: record };
  const seen: Record<'save' | 'run', (args: object) => Promise<unknown>>[] = [];

  function Probe() {
    const [renders, setRenders] = useState(0);
    seen.push({
      save: useMutation(anyApi.todos.save),
      run: useAction(anyApi.todos.run),
    });
    // Setting state while rendering renders again with the same hooks.
    if (renders < 2) setRenders(renders + 1);
    return null;
  }
  renderToString(
    createElement(BackendProvider as never, { client } as never, createElement(Probe)),
  );

  assert.equal(seen.length, 3);
  for (const { save, run } of seen) {
    assert.equal(save, seen[0].save);
    assert.equal(run, seen[0].run);
  }
  await seen[0].save({});
  await seen[0].run({});
  assert.deepEqual(called, ['todos:save', 'todos:run']);
});
