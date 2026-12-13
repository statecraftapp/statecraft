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

test('the output lock keeps the build steps a plugin added, under either name', () => {
  const entries = { bundle: '/s/entry.js' };
  const own = () => ({
    rolldownOptions: {
      input: { ...entries },
      output: { format: 'es' },
      external: ['react'],
      preserveEntrySignatures: 'strict',
      onwarn: 'user',
    },
  });
  const lock = lockOutput(own, true);
  const injected = { global: 'vite-plugin-node-polyfills/shims/global' };
  const plugin = { name: 'inject' };
  // What vite-plugin-node-polyfills adds on Vite 8, merged into the config.
  const config: Record<string, any> = {
    build: {
      ...own(),
      rollupOptions: { transform: { inject: injected }, plugins: [plugin], output: { manualChunks: 'app' } },
    },
  };
  config.build.rolldownOptions.input.extra = '/repo/extra.html';
  lock.config(config);
  const options = config.build.rolldownOptions;
  assert.deepEqual(options.transform, { inject: injected }, 'the inject step stays');
  assert.deepEqual(options.plugins, [plugin]);
  assert.equal(options.onwarn, 'user');
  assert.deepEqual(options.input, entries);
  assert.deepEqual(options.output, { format: 'es' }, "Statecraft's output wins");
  assert.deepEqual(options.external, ['react']);
  assert.equal(config.build.rollupOptions, undefined);
});

test('a plugin that adds a Rollup plugin from its config hook still runs in the build', async (t) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const vite = await import('vite');
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-vite-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'entry.js');
  // stream-http reads `global.fetch` when it loads.
  writeFileSync(entry, 'export const hasFetch = typeof global.fetch;\n');
  const outDir = path.join(dir, 'dist');
  // Stands in for `@rollup/plugin-inject`, which vite-plugin-node-polyfills adds.
  const injectGlobal = {
    name: 'inject-global',
    transform(code: string) {
      return code.includes('global.') ? `const global = globalThis;\n${code}` : null;
    },
  };
  const polyfills = { name: 'polyfills', config: () => ({ build: { rollupOptions: { plugins: [injectGlobal] } } }) };
  const own = (): Record<string, any> => ({
    outDir,
    write: true,
    emptyOutDir: true,
    minify: false,
    rollupOptions: {
      input: { bundle: entry },
      preserveEntrySignatures: 'strict',
      output: { format: 'es', entryFileNames: '[name].js' },
    },
  });
  await vite.build({
    configFile: false,
    root: dir,
    logLevel: 'silent',
    plugins: [polyfills, lockOutput(own, false)],
    build: own(),
  });
  assert.match(readFileSync(path.join(outDir, 'bundle.js'), 'utf8'), /const global = globalThis/);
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
