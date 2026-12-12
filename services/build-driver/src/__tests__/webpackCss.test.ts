import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeBundleCss } from '../adapters/webpack';

const statsWith = (assets: string[]) => ({ toJson: () => ({ entrypoints: { bundle: { assets: assets.map((name) => ({ name })) } } }) });

function outDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sc-webpack-css-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the bundle entry's stylesheets are joined in order, with relative urls fixed", (t) => {
  const dir = outDir(t);
  mkdirSync(path.join(dir, 'static'));
  writeFileSync(path.join(dir, 'static', 'vendor.css'), '.a{background:url(../assets/a.png)}');
  writeFileSync(
    path.join(dir, 'static', 'bundle.1234.css'),
    '.b{background:url("./b.svg")} .c{background:url(data:image/png;base64,xx)} .d{background:url(https://x.test/d.png)} .e{mask:url(#m)}',
  );
  assert.equal(writeBundleCss(statsWith(['runtime.js', 'static/vendor.css', 'static/bundle.1234.css', 'bundle.js']), dir), true);
  const css = readFileSync(path.join(dir, 'bundle.css'), 'utf8');
  assert.ok(css.indexOf('.a{') < css.indexOf('.b{'));
  assert.match(css, /url\(assets\/a\.png\)/);
  assert.match(css, /url\("static\/b\.svg"\)/);
  assert.match(css, /url\(data:image\/png;base64,xx\)/);
  assert.match(css, /url\(https:\/\/x\.test\/d\.png\)/);
  assert.match(css, /url\(#m\)/);
});

test('urls that start with a given prefix point into the output folder', (t) => {
  const dir = outDir(t);
  writeFileSync(path.join(dir, 'bundle.css'), '@font-face{src:url(/_next/static/media/a.woff2)} .x{background:url(/other/b.png)}');
  assert.equal(writeBundleCss(statsWith(['bundle.css']), dir, ['/_next/']), true);
  const css = readFileSync(path.join(dir, 'bundle.css'), 'utf8');
  assert.match(css, /url\(static\/media\/a\.woff2\)/);
  assert.match(css, /url\(\/other\/b\.png\)/);
});

test('a bundle.css the bundler wrote itself is kept, and a stale one is removed when there is no CSS', (t) => {
  const dir = outDir(t);
  writeFileSync(path.join(dir, 'bundle.css'), '.x{}');
  assert.equal(writeBundleCss(statsWith(['bundle.css', 'bundle.js']), dir), true);
  assert.equal(readFileSync(path.join(dir, 'bundle.css'), 'utf8'), '.x{}');
  assert.equal(writeBundleCss(statsWith(['bundle.js']), dir), false);
  assert.equal(existsSync(path.join(dir, 'bundle.css')), false);
});
