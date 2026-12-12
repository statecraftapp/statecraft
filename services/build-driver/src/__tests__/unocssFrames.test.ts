import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { frameScanModule, loadsUnocssStylesheet, unocssContext, unocssFrames } from '../unocssFrames';
import { DriverError } from '../types';

test('the UnoCSS context comes from the unocss:api plugin', () => {
  const ctx = { extract: async () => {} };
  assert.equal(unocssContext([{ name: 'other' }, { name: 'unocss:api', api: { getContext: () => ctx } }]), ctx);
  assert.throws(() => unocssContext([{ name: 'vite:react' }]), (e) => e instanceof DriverError && /pluginFilter\.exclude/.test(e.suggestion ?? ''));
});

test("a stylesheet that resolves to UnoCSS's module counts", () => {
  assert.equal(loadsUnocssStylesheet(['/repo/src/index.css', '/__uno.css']), true);
  assert.equal(loadsUnocssStylesheet(['/repo/src/index.css', null]), false);
});

test('frames already in the folders are read at start', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sc-uno-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'p'));
  writeFileSync(path.join(dir, 'p', 'a.jsx'), '<div className="mt-7" />');
  const seen: string[] = [];
  const frames = await unocssFrames({ extract: async (code) => void seen.push(code) }, [dir]);
  assert.deepEqual(seen, ['<div className="mt-7" />']);
  await frames.extract('/x.jsx', 'b');
  assert.equal(seen.length, 2);
});

test('the frame-scan module holds the code of each frame as a string', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sc-uno-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frames = path.join(dir, 'frames');
  mkdirSync(frames);
  writeFileSync(path.join(frames, 'a.jsx'), 'export default () => <div className="p-[3px]" />');
  const scan = frameScanModule(path.join(dir, 'scratch'), [frames]);
  t.after(() => scan.close());
  assert.match(scan.file, /statecraft-frame-scan\.jsx$/);
  assert.match(readFileSync(scan.file, 'utf8'), /"export default \(\) => <div className=\\"p-\[3px\]\\" \/>",/);
});
