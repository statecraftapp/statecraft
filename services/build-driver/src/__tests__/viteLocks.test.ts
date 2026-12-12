import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lockOutput } from '../adapters/vite';
import { ownServerOptions, withIgnored } from '../serve';

test("the output lock puts back Statecraft's entries after a plugin changed them in place", () => {
  const entries = { bundle: '/s/entry.js' };
  const own = () => ({ cssCodeSplit: false, rolldownOptions: { input: { ...entries } } });
  const lock = lockOutput(own, true);
  const config: Record<string, any> = { build: own() };
  // A theme plugin adds its stylesheet to the input it was given.
  config.build.rolldownOptions.input['themes/default'] = '/repo/themes/default.scss';
  lock.config(config);
  assert.deepEqual(config.build.rolldownOptions.input, entries);
  const env: Record<string, any> = { build: { rolldownOptions: { input: { app: 'index.html' } }, rollupOptions: {} } };
  lock.configEnvironment('client', env);
  assert.deepEqual(env.build.rolldownOptions.input, entries);
  assert.equal(env.build.rollupOptions, undefined);
});

test("the live server replaces the repo's hot-update port in both server.hmr and server.ws", () => {
  const repo = { hmr: { clientPort: 3036 }, ws: { clientPort: 3036, host: 'app.test' }, port: 5173 };
  const server = { ...repo, ...ownServerOptions(4100) };
  assert.deepEqual(server.ws, {});
  assert.deepEqual(server.hmr, {});
  assert.equal(server.port, 4100);
  assert.equal(server.strictPort, true);
});

test("the live server adds its frame-folder test to the repo's watch.ignored", () => {
  const test = (f: string) => f.startsWith('/frames/');
  assert.deepEqual(withIgnored(undefined, test), [test]);
  assert.deepEqual(withIgnored('**/dist/**', test), ['**/dist/**', test]);
  assert.deepEqual(withIgnored([/tmp/, '**/x/**'], test), [/tmp/, '**/x/**', test]);
});
