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

test('a stylesheet that imports a public file builds, and the public folder is not copied', async (t) => {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const vite = await import('vite');
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-vite-public-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Statecraft's own src/ui/Root/global.css has this import.
  mkdirSync(path.join(dir, 'public', 'fonts'), { recursive: true });
  writeFileSync(path.join(dir, 'public', 'fonts', 'fonts.css'), '@font-face { font-family: Inter; src: url(/fonts/inter.woff2); }\n');
  writeFileSync(path.join(dir, 'global.css'), "@import url('/fonts/fonts.css');\n.a { color: red; }\n");
  const entry = path.join(dir, 'entry.js');
  writeFileSync(entry, "import './global.css';\nexport const a = 1;\n");
  const outDir = path.join(dir, 'dist');
  const own = (): Record<string, any> => ({
    outDir,
    write: true,
    emptyOutDir: true,
    copyPublicDir: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: { bundle: entry },
      preserveEntrySignatures: 'strict',
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        assetFileNames: (info: { name?: string }) => (info.name?.endsWith('.css') ? 'bundle.css' : '[name][extname]'),
      },
    },
  });
  await vite.build({ configFile: false, root: dir, logLevel: 'silent', plugins: [lockOutput(own, false)], build: own() });
  const css = readFileSync(path.join(outDir, 'bundle.css'), 'utf8');
  assert.match(css, /font-family:\s*Inter/);
  assert.equal(existsSync(path.join(outDir, 'fonts')), false, 'the public folder is not copied');
});

test("the live server replaces the repo's hot-update port in both server.hmr and server.ws", () => {
  const repo = { hmr: { clientPort: 3036 }, ws: { clientPort: 3036, host: 'app.test' }, port: 5173 };
  const server = { ...repo, ...ownServerOptions(4100) };
  assert.deepEqual(server.ws, {});
  assert.deepEqual(server.hmr, {});
  assert.equal(server.port, 4100);
  assert.equal(server.strictPort, true);
});

test('the live server writes full addresses for assets on its own port, and none behind a proxy', () => {
  const repo = { origin: 'https://app.test' };
  assert.equal({ ...repo, ...ownServerOptions(4100) }.origin, 'http://127.0.0.1:4100');
  assert.equal({ ...repo, ...ownServerOptions(4100, '/dev/ds1/4100/n.s/') }.origin, undefined);
});

test('a font address in injected CSS points at the dev server, not the canvas', async () => {
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const vite = await import('vite');
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'sc-origin-')));
  try {
    const root = path.join(dir, 'app');
    mkdirSync(path.join(dir, 'fonts'), { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(dir, 'fonts', 'inter.woff2'), 'font');
    writeFileSync(path.join(root, 'a.css'), "@font-face { font-family: Inter; src: url('../fonts/inter.woff2'); }");
    const server = await vite.createServer({
      configFile: false,
      root,
      logLevel: 'silent',
      appType: 'custom',
      // `ws` is a Vite 8 setting that the installed types may not list.
      server: { ...ownServerOptions(4100), fs: { allow: [dir] }, watch: null } as any,
    });
    try {
      const out = await server.transformRequest('/a.css');
      assert.ok(out, 'no CSS module');
      assert.match(out.code, /url\(['"]?http:\/\/127\.0\.0\.1:4100\/@fs\/[^)]*inter\.woff2/, out.code);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the live server adds its frame-folder test to the repo's watch.ignored", () => {
  const test = (f: string) => f.startsWith('/frames/');
  assert.deepEqual(withIgnored(undefined, test), [test]);
  assert.deepEqual(withIgnored('**/dist/**', test), ['**/dist/**', test]);
  assert.deepEqual(withIgnored([/tmp/, '**/x/**'], test), [/tmp/, '**/x/**', test]);
});
