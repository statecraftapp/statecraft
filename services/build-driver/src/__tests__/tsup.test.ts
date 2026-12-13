import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as esbuild from 'esbuild';
import { prepareTsup, publicFolderEsbuildPlugin, tsupPublicDir } from '../adapters/tsup';
import { takeWarnings } from '../failure';
import type { DriverInput } from '../types';

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the public folder comes only from the tsup config', () => {
  assert.equal(tsupPublicDir({}, '/repo'), null);
  assert.equal(tsupPublicDir({ publicDir: false }, '/repo'), null);
  assert.equal(tsupPublicDir({ publicDir: true }, '/repo'), path.join('/repo', 'public'));
  assert.equal(tsupPublicDir({ publicDir: 'static' }, '/repo'), path.join('/repo', 'static'));
});

test('a stylesheet imports a public file, and url(/...) stays as written', async (t) => {
  const dir = tempDir(t, 'sc-tsup-public-');
  // Statecraft's own src/ui/Root/global.css has this import.
  mkdirSync(path.join(dir, 'public', 'fonts'), { recursive: true });
  writeFileSync(
    path.join(dir, 'public', 'fonts', 'fonts.css'),
    '@font-face { font-family: Inter; src: url(/fonts/inter.woff2); }\n',
  );
  writeFileSync(path.join(dir, 'public', 'fonts', 'inter.woff2'), 'font');
  // An absolute path on disk still resolves as a file.
  writeFileSync(path.join(dir, 'tokens.css'), '.t { color: blue; }\n');
  writeFileSync(
    path.join(dir, 'global.css'),
    `@import url('/fonts/fonts.css');\n@import ${JSON.stringify(path.join(dir, 'tokens.css'))};\n.a { background: url(/images/missing.png); }\n`,
  );
  const outdir = path.join(dir, 'dist');
  await esbuild.build({
    entryPoints: [path.join(dir, 'global.css')],
    bundle: true,
    outdir,
    logLevel: 'silent',
    plugins: [publicFolderEsbuildPlugin(path.join(dir, 'public'))],
  });
  const css = (await import('node:fs')).readFileSync(path.join(outdir, 'global.css'), 'utf8');
  assert.match(css, /font-family:\s*Inter/);
  assert.match(css, /url\(\/fonts\/inter\.woff2\)/);
  assert.match(css, /color:\s*blue/);
  assert.match(css, /url\(\/images\/missing\.png\)/);
  assert.equal(existsSync(path.join(outdir, 'fonts')), false, 'the public folder is not copied');
  assert.equal(existsSync(path.join(outdir, 'inter.woff2')), false, 'the font is not copied');
});

test('with no public folder, importing an absolute path that is not a file fails as before', async (t) => {
  const dir = tempDir(t, 'sc-tsup-nopublic-');
  writeFileSync(path.join(dir, 'global.css'), "@import url('/fonts/fonts.css');\n");
  await assert.rejects(
    esbuild.build({
      entryPoints: [path.join(dir, 'global.css')],
      bundle: true,
      write: false,
      logLevel: 'silent',
      plugins: [publicFolderEsbuildPlugin(null)],
    }),
    /Could not resolve "\/fonts\/fonts\.css"/,
  );
});

test('the tsup options never copy the public folder but keep it readable', async (t) => {
  const dir = tempDir(t, 'sc-tsup-options-');
  const input = {
    repoRoot: dir,
    configRoot: dir,
    scratch: path.join(dir, 'scratch'),
    framework: 'react',
    bundler: 'tsup',
    entry: { path: path.join(dir, 'index.ts') },
    styles: [],
    externals: [],
    fallbackExternals: [],
    defines: [],
    pluginExclude: [],
  } as unknown as DriverInput;
  takeWarnings();
  writeFileSync(path.join(dir, 'index.ts'), 'export const a = 1;\n');
  const prepared = await prepareTsup(input, { publicDir: true });
  takeWarnings();
  assert.equal(prepared.options.publicDir, false);
  const names = prepared.options.esbuildPlugins.map((p: { name: string }) => p.name);
  assert.ok(names.includes('statecraft:public-folder'), names.join(', '));
});
