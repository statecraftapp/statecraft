import assert from 'node:assert/strict';
import fs from 'node:fs';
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
