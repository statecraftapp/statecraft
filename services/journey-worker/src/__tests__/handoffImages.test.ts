import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { copyHandoffImages } from '../export/handoffImages';
import type { ProjectReadout } from '../outbound/readProject';

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-handoff-images-'));
  made.push(dir);
  return dir;
}

const LOCAL = 'http://127.0.0.1:3210/api/storage/abc';
const design: ProjectReadout = {
  states: [
    { id: 's1', name: 'Home', code: `<div><img src="${LOCAL}" data-sc-image-id="kg2abc12345678" /></div>` },
    { id: 's2', name: 'Gone', code: '<img src="http://127.0.0.1:3210/api/storage/x" data-sc-image-id="kg2gone0000000" />' },
  ],
  transitions: [],
  meta: {},
};

test('copies stored images into the folder and points the design at them', async () => {
  const repo = tempDir();
  const result = await copyHandoffImages({
    design,
    repoRoot: repo,
    folder: 'public/images',
    getStoredImages: async (ids) => {
      assert.deepEqual(ids, ['kg2abc12345678', 'kg2gone0000000']);
      return [{ storageId: 'kg2abc12345678', fileName: 'logo.png', mime: 'image/png', url: LOCAL }];
    },
    download: async (url) => {
      assert.equal(url, LOCAL);
      return Buffer.from('png-bytes');
    },
  });
  assert.deepEqual(result.copied.map((c) => c.path), ['public/images/logo-12345678.png']);
  assert.equal(readFileSync(path.join(repo, 'public/images/logo-12345678.png'), 'utf8'), 'png-bytes');
  assert.ok(result.design.states[0].code.includes('src="public/images/logo-12345678.png"'));
  assert.ok(!result.design.states[0].code.includes(LOCAL));
  assert.deepEqual(result.missing, ['kg2gone0000000']);
  // The image Statecraft no longer holds keeps its tag as it was.
  assert.equal(result.design.states[1].code, design.states[1].code);
});

test('does nothing for a design without images', async () => {
  const plain: ProjectReadout = { states: [{ id: 'a', name: 'A', code: '<p>Hi</p>' }], transitions: [], meta: {} };
  const result = await copyHandoffImages({
    design: plain,
    repoRoot: tempDir(),
    folder: 'public/images',
    getStoredImages: async () => assert.fail('should not look up images'),
  });
  assert.equal(result.design, plain);
  assert.equal(result.copied.length, 0);
});

test('refuses a folder that links outside the repository', async () => {
  const repo = tempDir();
  const outside = tempDir();
  symlinkSync(outside, path.join(repo, 'public'));
  const result = await copyHandoffImages({
    design,
    repoRoot: repo,
    folder: 'public/images',
    getStoredImages: async () => [
      { storageId: 'kg2abc12345678', fileName: 'logo.png', mime: 'image/png', url: LOCAL },
    ],
    download: async () => Buffer.from('png-bytes'),
  });
  assert.equal(result.copied.length, 0);
  assert.equal(result.failed.length, 1);
  assert.ok(result.design.states[0].code.includes(LOCAL));
});
