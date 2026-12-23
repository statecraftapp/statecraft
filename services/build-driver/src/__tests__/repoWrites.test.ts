import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pluginName as webpackPluginName } from '../adapters/webpack';
import { setUserPlugins } from '../failure';
import { devServerRepoWriteWarning, repoRelativeWritePath, watchServeRepoWrites } from '../repoWrites';
import type { DriverWarning } from '../types';

test('repoRelativeWritePath ignores scratch, node_modules, .git, Vite temp configs, and framework caches', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-repo-writes-'));
  try {
    const scratch = path.join(dir, '.statecraft-live-build', 'ui', 'serve');
    mkdirSync(scratch, { recursive: true });
    assert.equal(repoRelativeWritePath(path.join(dir, 'src', 'components.d.ts'), dir, scratch), 'src/components.d.ts');
    assert.equal(repoRelativeWritePath(path.join(scratch, 'live-frames', 'a.jsx'), dir, scratch), null);
    assert.equal(repoRelativeWritePath(path.join(dir, 'node_modules', '.vite', 'deps.json'), dir, scratch), null);
    assert.equal(repoRelativeWritePath(path.join(dir, '.git', 'index'), dir, scratch), null);
    assert.equal(repoRelativeWritePath(path.join(dir, '.nuxt', 'tsconfig.json'), dir, scratch), null);
    assert.equal(repoRelativeWritePath(path.join(dir, '.astro', 'types.d.ts'), dir, scratch), null);
    assert.equal(repoRelativeWritePath(path.join(dir, '.next', 'types', 'app.d.ts'), dir, scratch), null);
    assert.equal(
      repoRelativeWritePath(path.join(dir, 'vite.config.ts.timestamp-1734350000000-deadbeef1234.mjs'), dir, scratch),
      null,
    );
    assert.equal(repoRelativeWritePath(path.join(dir, '.statecraft-ci-build', 'x.js'), dir, scratch), null);
    assert.equal(repoRelativeWritePath(path.join(dir, '..', 'outside.txt'), dir, scratch), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watchServeRepoWrites reports surviving startup and live writes while dropping unlinked temp files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-repo-writes-live-'));
  const scratch = path.join(dir, '.statecraft-live-build', 'serve');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'node_modules', '.vite'), { recursive: true });
  mkdirSync(scratch, { recursive: true });

  setUserPlugins(['vite:dts', 'react']);
  const liveWarnings: DriverWarning[] = [];
  const watcher = watchServeRepoWrites({ repoRoot: dir, scratch }, (w) => liveWarnings.push(w));
  try {
    // Startup writes: scratch, node_modules, and transient unlinked files stay silent.
    writeFileSync(path.join(scratch, 'entry.js'), 'export {};\n');
    writeFileSync(path.join(dir, 'node_modules', '.vite', 'meta.json'), '{}');
    const transient = path.join(dir, 'src', '.tmp-probe');
    writeFileSync(transient, 'x');
    unlinkSync(transient);
    writeFileSync(path.join(dir, 'src', 'index.d.ts'), 'export {};\n');

    const initial = watcher.takeInitialWarning();
    assert.ok(initial);
    assert.equal(initial.code, 'repo_modified_by_dev_server');
    assert.match(initial.message, /src\/index\.d\.ts/);
    assert.doesNotMatch(initial.message, /\.tmp-probe/);
    assert.match(initial.message, /vite:dts, react/);
    assert.match(initial.message, /build\.pluginFilter\.exclude/);
    assert.equal(liveWarnings.length, 0);

    // Live editing write after the server is ready triggers a live warning naming both files.
    await writeFile(path.join(dir, 'src', 'Button.d.ts'), 'export {};\n');
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(liveWarnings.length, 1);
    assert.match(liveWarnings[0].message, /src\/Button\.d\.ts/);
    assert.match(liveWarnings[0].message, /src\/index\.d\.ts/);
  } finally {
    watcher.stop();
    setUserPlugins([]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('webpack pluginName prefers plain object name over Object constructor', () => {
  class NamedPlugin {}
  assert.equal(webpackPluginName(new NamedPlugin()), 'NamedPlugin');
  assert.equal(webpackPluginName({ name: 'custom-dts-plugin', apply() {} }), 'custom-dts-plugin');
});

test('devServerRepoWriteWarning caps long file lists', () => {
  const many = Array.from({ length: 12 }, (_, i) => `dist/f${String(i).padStart(2, '0')}.d.ts`);
  const warning = devServerRepoWriteWarning(many, []);
  assert.ok(warning);
  assert.match(warning.message, /\+2 more/);
  assert.match(warning.message, /build\.pluginFilter\.exclude/);
});

test('absolutePaths lists every repo write a build made, including files removed again', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-repo-writes-build-'));
  const scratch = path.join(dir, '.statecraft-live-build', 'ui');
  mkdirSync(path.join(dir, 'apps', 'web'), { recursive: true });
  mkdirSync(scratch, { recursive: true });
  const watcher = watchServeRepoWrites({ repoRoot: dir, scratch }, () => {});
  try {
    // An archiver plugin zips the output next to the app's config.
    writeFileSync(path.join(dir, 'apps', 'web', 'dist.zip'), 'zip');
    const temp = path.join(dir, 'apps', 'web', 'dist.zip.partial');
    writeFileSync(temp, 'x');
    unlinkSync(temp);
    writeFileSync(path.join(scratch, 'bundle.js'), '');
  } finally {
    watcher.stop();
  }
  const real = realpathSync(dir);
  assert.deepEqual(watcher.absolutePaths(), [
    path.join(real, 'apps', 'web', 'dist.zip'),
    path.join(real, 'apps', 'web', 'dist.zip.partial'),
  ]);
  rmSync(dir, { recursive: true, force: true });
});
