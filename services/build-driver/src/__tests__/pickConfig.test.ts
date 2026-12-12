import assert from 'node:assert/strict';
import test from 'node:test';
import { pickConfig } from '../pickConfig';
import { DriverError, type DriverInput } from '../types';

const input = (configIndex?: number) => ({ configIndex }) as DriverInput;
const describe = (c: { input: string }) => `input ${c.input}`;
const list = [{ input: 'src/index.ts' }, { input: 'dist/index.d.ts' }];

test('a single configuration is used as it is', () => {
  assert.deepEqual(pickConfig({ input: 'a' }, input(), describe), { input: 'a' });
  assert.deepEqual(pickConfig([{ input: 'a' }], input(), describe), { input: 'a' });
});

test('a list needs an index, and the error lists the configurations', () => {
  assert.throws(
    () => pickConfig(list, input(), describe),
    (e: unknown) => e instanceof DriverError && /0: input src\/index\.ts\n1: input dist\/index\.d\.ts/.test(e.detail) && /bundlerConfigIndex/.test(e.suggestion ?? ''),
  );
});

test('the index picks a configuration, counting from 0', () => {
  assert.deepEqual(pickConfig(list, input(1), describe), { input: 'dist/index.d.ts' });
});

test('an index past the end, or on a single configuration, is an error', () => {
  assert.throws(() => pickConfig(list, input(2), describe), /No configuration at that index/);
  assert.throws(() => pickConfig({ input: 'a' }, input(1), describe), /No configuration at that index/);
  assert.deepEqual(pickConfig({ input: 'a' }, input(0), describe), { input: 'a' });
});

test('a key picks one configuration from an object export', () => {
  const electron = { main: { input: 'main.ts' }, preload: { input: 'preload.ts' }, renderer: { input: 'src/main.tsx' } };
  const byKey = { configIndex: 'renderer' } as DriverInput;
  assert.deepEqual(pickConfig(electron as never, byKey, describe), { input: 'src/main.tsx' });
  assert.throws(
    () => pickConfig(electron as never, { configIndex: 'web' } as DriverInput, describe),
    (e: unknown) => e instanceof DriverError && /main, preload, renderer/.test(e.detail),
  );
  assert.throws(() => pickConfig(list, byKey, describe), (e: unknown) => e instanceof DriverError);
});

test('a name picks the configuration in a list with that `name`', () => {
  const rsbuild = [{ name: 'client', target: 'web' }, { name: 'server', target: 'node' }];
  assert.deepEqual(pickConfig(rsbuild as never, { configIndex: 'client' } as DriverInput, describe), { name: 'client', target: 'web' });
  assert.throws(
    () => pickConfig(rsbuild as never, { configIndex: 'web' } as DriverInput, describe),
    (e: unknown) => e instanceof DriverError && /client, server/.test(e.detail),
  );
});
