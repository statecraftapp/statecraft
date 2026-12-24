import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import config from '../vite.config.ts';

// `src/ui/Root/global.css` imports `/fonts/fonts.css`. Vite finds it, and
// copies the fonts it names, only when the public folder holds `fonts/`.
test('the desktop app build serves the shared fonts', () => {
  assert.ok(config.publicDir, 'publicDir is set');
  const css = fs.readFileSync(path.join(config.publicDir, 'fonts', 'fonts.css'), 'utf8');
  const files = [...css.matchAll(/url\("\/fonts\/([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(files.length > 0, 'fonts.css names its font files');
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(config.publicDir, 'fonts', file)), `${file} is in the public folder`);
  }
});

// The root public folder also holds the canvas's scripts and the web app's
// icons. The desktop app build copies only the fonts.
test('the desktop app build copies only the fonts from the public folder', async () => {
  assert.equal(config.build.copyPublicDir, false);
  const plugin = config.plugins.flat().find((p) => p && p.name === 'statecraft-copy-shared-fonts');
  assert.ok(plugin, 'the font copy plugin is in the config');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-tray-dist-'));
  try {
    plugin.configResolved({ root: out, build: { outDir: 'dist' } });
    plugin.writeBundle();
    assert.deepEqual(fs.readdirSync(path.join(out, 'dist')), ['fonts']);
    assert.ok(fs.existsSync(path.join(out, 'dist', 'fonts', 'fonts.css')));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
