import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectRepoBundler, parseMinMajor } from '../dsImport/detectBundler.js';
import { renderCiBuildBlocks, renderGeneratedManifest } from '../dsImport/manifest.js';
import { renderMinimalManifest } from '../dsImport/bundlerRunner.js';
import { buildAnalyzePrompt, buildRefinePrompt } from '../dsImport/prompts.js';
import type { ProposedComponent, ProposedConfigPatch } from '../backendClient.js';

async function makeTempRepo(
  t: test.TestContext,
  files: Record<string, string>,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-ds-bundler-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('parseMinMajor handles common semver ranges and non-semver tags', () => {
  assert.equal(parseMinMajor('^5.4.0'), 5);
  assert.equal(parseMinMajor('~3.2.7'), 3);
  assert.equal(parseMinMajor('>=15.0.0'), 15);
  assert.equal(parseMinMajor('4.x'), 4);
  assert.equal(parseMinMajor('<4.0.0'), 3);
  assert.equal(parseMinMajor('npm:vite@^5.2.0'), 5);
  assert.equal(parseMinMajor('latest'), null);
  assert.equal(parseMinMajor('*'), null);
  assert.equal(parseMinMajor('workspace:*'), null);
  assert.equal(parseMinMajor('catalog:'), null);
});

test('detectRepoBundler detects Vite 5 with vite.config.ts', async (t) => {
  const repo = await makeTempRepo(t, {
    'package.json': JSON.stringify({ devDependencies: { vite: '^5.4.0' } }),
    'vite.config.ts': 'export default {};\n',
  });
  const detected = await detectRepoBundler(repo);
  assert.deepEqual(detected, {
    bundler: 'vite',
    detectedVersion: '^5.4.0',
  });
});

test('detectRepoBundler falls back to null for Vite 3 (< 4)', async (t) => {
  const repo = await makeTempRepo(t, {
    'package.json': JSON.stringify({ devDependencies: { vite: '^3.2.7' } }),
    'vite.config.ts': 'export default {};\n',
  });
  assert.equal(await detectRepoBundler(repo), null);
});

test('detectRepoBundler checks installed node_modules version over catalog/workspace ranges', async (t) => {
  const oldRepo = await makeTempRepo(t, {
    'package.json': JSON.stringify({ devDependencies: { vite: 'catalog:' } }),
    'vite.config.ts': 'export default {};\n',
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', version: '3.2.9' }),
  });
  assert.equal(await detectRepoBundler(oldRepo), null);

  const modernRepo = await makeTempRepo(t, {
    'package.json': JSON.stringify({ devDependencies: { vite: 'catalog:' } }),
    'vite.config.ts': 'export default {};\n',
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', version: '6.0.1' }),
  });
  assert.deepEqual(await detectRepoBundler(modernRepo), {
    bundler: 'vite',
    detectedVersion: '6.0.1',
  });
});

test('detectRepoBundler detects Next.js 15 over webpack devDep and rejects Next.js 14', async (t) => {
  const next15 = await makeTempRepo(t, {
    'package.json': JSON.stringify({
      dependencies: { next: '^15.1.0', react: '^19.0.0' },
      devDependencies: { webpack: '^5.90.0' },
    }),
    'next.config.mjs': 'export default {};\n',
  });
  assert.deepEqual(await detectRepoBundler(next15), {
    bundler: 'nextjs',
    detectedVersion: '^15.1.0',
  });

  const next14 = await makeTempRepo(t, {
    'package.json': JSON.stringify({ dependencies: { next: '^14.2.5' } }),
    'next.config.mjs': 'export default {};\n',
  });
  assert.equal(await detectRepoBundler(next14), null);
});

test('detectRepoBundler detects Nuxt 3 and Astro ahead of Vite', async (t) => {
  const nuxtRepo = await makeTempRepo(t, {
    'package.json': JSON.stringify({
      dependencies: { nuxt: '^3.14.0' },
      devDependencies: { vite: '^5.4.0' },
    }),
    'nuxt.config.ts': 'export default {};\n',
  });
  assert.equal((await detectRepoBundler(nuxtRepo))?.bundler, 'nuxt');

  const astroRepo = await makeTempRepo(t, {
    'package.json': JSON.stringify({
      dependencies: { astro: '^4.15.0' },
      devDependencies: { vite: '^5.4.0' },
    }),
    'astro.config.mjs': 'export default {};\n',
  });
  assert.equal((await detectRepoBundler(astroRepo))?.bundler, 'astro');
});

test('detectRepoBundler detects Webpack 5 with config file and requires config file', async (t) => {
  const withConfig = await makeTempRepo(t, {
    'package.json': JSON.stringify({ devDependencies: { webpack: '^5.90.0' } }),
    'webpack.config.js': 'module.exports = {};\n',
  });
  assert.deepEqual(await detectRepoBundler(withConfig), {
    bundler: 'webpack',
    bundlerConfig: 'webpack.config.js',
    detectedVersion: '^5.90.0',
  });

  const withoutConfig = await makeTempRepo(t, {
    'package.json': JSON.stringify({ devDependencies: { webpack: '^5.90.0' } }),
  });
  assert.equal(await detectRepoBundler(withoutConfig), null);

  // Config-file-backed webpack takes precedence over dep-only vite (e.g. from vitest).
  const webpackPlusViteDep = await makeTempRepo(t, {
    'package.json': JSON.stringify({
      devDependencies: { webpack: '^5.90.0', vite: '^5.4.0' },
    }),
    'webpack.config.cjs': 'module.exports = {};\n',
  });
  assert.deepEqual(await detectRepoBundler(webpackPlusViteDep), {
    bundler: 'webpack',
    bundlerConfig: 'webpack.config.cjs',
    detectedVersion: '^5.90.0',
  });
});

test('detectRepoBundler detects rspack, rsbuild, rollup, tsup, and tsdown', async (t) => {
  const cases: Array<{
    files: Record<string, string>;
    bundler: string;
    bundlerConfig?: string;
  }> = [
    {
      files: {
        'package.json': JSON.stringify({ devDependencies: { '@rsbuild/core': '^1.1.0' } }),
        'rsbuild.config.ts': 'export default {};\n',
      },
      bundler: 'rsbuild',
    },
    {
      files: {
        'package.json': JSON.stringify({ devDependencies: { '@rspack/core': '^1.0.0' } }),
        'rspack.config.mjs': 'export default {};\n',
      },
      bundler: 'rspack',
      bundlerConfig: 'rspack.config.mjs',
    },
    {
      files: {
        'package.json': JSON.stringify({ devDependencies: { rollup: '^4.20.0' } }),
        'rollup.config.mjs': 'export default {};\n',
      },
      bundler: 'rollup',
      bundlerConfig: 'rollup.config.mjs',
    },
    {
      files: {
        'package.json': JSON.stringify({ devDependencies: { tsup: '^8.2.0' } }),
        'tsup.config.ts': 'export default {};\n',
      },
      bundler: 'tsup',
      bundlerConfig: 'tsup.config.ts',
    },
    {
      files: {
        'package.json': JSON.stringify({ devDependencies: { tsdown: '^0.12.0' } }),
        'tsdown.config.ts': 'export default {};\n',
      },
      bundler: 'tsdown',
      bundlerConfig: 'tsdown.config.ts',
    },
  ];

  for (const c of cases) {
    const repo = await makeTempRepo(t, c.files);
    const detected = await detectRepoBundler(repo);
    assert.equal(detected?.bundler, c.bundler);
    assert.equal(detected?.bundlerConfig, c.bundlerConfig);
  }
});

test('detectRepoBundler returns null for bundler-less repos and ignores peerDependencies', async (t) => {
  const tscLib = await makeTempRepo(t, {
    'package.json': JSON.stringify({
      name: 'pure-tsc-ui',
      devDependencies: { typescript: '^5.6.0', '@swc/core': '^1.7.0' },
      peerDependencies: { next: '>=15.0.0', vite: '>=5.0.0' },
    }),
  });
  assert.equal(await detectRepoBundler(tscLib), null);
});

test('detectRepoBundler supports monorepo subpackages with hoisted deps', async (t) => {
  const monorepo = await makeTempRepo(t, {
    'package.json': JSON.stringify({
      private: true,
      devDependencies: { vite: '^5.4.0' },
    }),
    'packages/ui/package.json': JSON.stringify({ name: '@acme/ui' }),
    'packages/ui/vite.config.ts': 'export default {};\n',
  });
  const detected = await detectRepoBundler(monorepo, { subDir: 'packages/ui' });
  assert.deepEqual(detected, {
    bundler: 'vite',
    bundlerConfig: 'packages/ui/vite.config.ts',
    bundlerRoot: 'packages/ui',
    detectedVersion: '^5.4.0',
  });
});

test('renderCiBuildBlocks emits build.bundler and omits legacy-only keys in repo-bundler mode', () => {
  const config: ProposedConfigPatch = {
    framework: 'react',
    bundler: 'vite',
    entry: 'src/index.ts',
    frameSource: "import './src/globals.css';\nexport default ({ children }) => children;",
    pluginsSource: 'export default [];',
    extraPackages: { 'unplugin-auto-import': '^0.18.0' },
    tailwindMode: 'v4',
    tailwindGlobalsCss: ['src/globals.css'],
    cssEngine: 'vanilla-extract',
    resolveConditions: ['source'],
    scssShared: 'src/tokens.scss',
    scssLoadPaths: ['src/styles'],
    aliases: [{ name: '@', path: './src' }],
    defines: [{ key: '__APP_VERSION__', value: '"1.0.0"' }],
    packageManager: 'pnpm@9.15.0',
  };

  const yaml = renderCiBuildBlocks(config).join('\n');
  assert.match(yaml, /^build:\n {2}framework: react\n {2}bundler: vite\n {2}entry: src\/index\.ts/m);
  assert.match(yaml, /frameSource: \|/);
  assert.match(yaml, /install:\n {2}packageManager: pnpm@9\.15\.0/);
  assert.match(yaml, /aliases:\n {2}- name: "@"\n {4}path: \.\/src/);
  assert.match(yaml, /defines:\n {2}- key: __APP_VERSION__/);

  // Legacy-only keys must not be emitted in repo-bundler mode.
  assert.doesNotMatch(yaml, /pluginsSource:/);
  assert.doesNotMatch(yaml, /extraPackages:/);
  assert.doesNotMatch(yaml, /tailwind:/);
  assert.doesNotMatch(yaml, /cssEngine:/);
  assert.doesNotMatch(yaml, /resolveConditions:/);
  assert.doesNotMatch(yaml, /scssShared:/);
  assert.doesNotMatch(yaml, /scssLoadPaths:/);
});

test('renderCiBuildBlocks emits bundlerConfig and bundlerRoot when set', () => {
  const yaml = renderCiBuildBlocks({
    framework: 'react',
    bundler: 'webpack',
    bundlerConfig: 'packages/ui/webpack.config.js',
    bundlerRoot: 'packages/ui',
    entry: 'packages/ui/src/index.ts',
  }).join('\n');

  assert.match(yaml, / {2}bundler: webpack/);
  assert.match(yaml, / {2}bundlerConfig: packages\/ui\/webpack\.config\.js/);
  assert.match(yaml, / {2}bundlerRoot: packages\/ui/);
});

test('renderCiBuildBlocks preserves legacy output when bundler is omitted or legacy', () => {
  const baseConfig: ProposedConfigPatch = {
    framework: 'vue',
    entry: 'src/index.ts',
    pluginsSource: 'export default [];',
    extraPackages: { defu: '^6.1.4' },
    tailwindMode: 'v3',
    tailwindConfig: 'tailwind.config.ts',
    tailwindGlobalsCss: ['src/index.css'],
    scssShared: 'src/vars.scss',
  };

  for (const bundler of [undefined, 'legacy'] as const) {
    const yaml = renderCiBuildBlocks({ ...baseConfig, bundler }).join('\n');
    assert.doesNotMatch(yaml, / {2}bundler:/);
    assert.match(yaml, / {2}pluginsSource: \|/);
    assert.match(yaml, / {2}extraPackages:/);
    assert.match(yaml, /tailwind:\n {2}build:\n {4}mode: v3/);
    assert.match(yaml, /scssShared: src\/vars\.scss/);
  }
});

test('renderMinimalManifest and renderGeneratedManifest emit build.bundler identically', () => {
  const config: ProposedConfigPatch = {
    name: 'Acme UI',
    framework: 'react',
    bundler: 'nextjs',
    entry: 'src/components/index.ts',
    styleCache: 'emotion',
  };
  const components: ProposedComponent[] = [
    { name: 'Button', description: 'Primary action button', included: true },
  ];

  const minimal = renderMinimalManifest(config, components);
  assert.match(minimal, / {2}bundler: nextjs/);
  assert.match(minimal, /styleCache:\n {2}kind: emotion/);
  assert.match(minimal, /scope:\n {2}- Button/);

  const generated = renderGeneratedManifest({ config, components, repo: 'acme/ui' });
  assert.match(generated.statecraftYaml, / {2}bundler: nextjs/);
  assert.doesNotMatch(generated.dsYaml, /bundler:/);
});

test('prompts reflect detected repo bundler vs legacy mode', () => {
  const nativePrompt = buildAnalyzePrompt({
    repoLabel: 'acme/ui',
    detectedBundler: { bundler: 'vite', detectedVersion: '^5.4.0' },
  });
  assert.match(nativePrompt, /repo bundler detected: `vite`/);
  assert.match(nativePrompt, /build\.bundler: vite/);

  const legacyPrompt = buildAnalyzePrompt({
    repoLabel: 'acme/tsc-ui',
    detectedBundler: null,
  });
  assert.match(legacyPrompt, /legacy built-in Vite bundler/);

  const refinePrompt = buildRefinePrompt({
    repoLabel: 'acme/ui',
    detectedBundler: { bundler: 'webpack', bundlerConfig: 'webpack.config.js' },
    currentConfig: { framework: 'react', bundler: 'webpack' },
    currentComponents: [{ name: 'Button', included: true }],
    refinementText: 'Add Card component',
  });
  assert.match(refinePrompt, /repo bundler detected: `webpack`/);
  assert.match(refinePrompt, /webpack\.config\.js/);
});
