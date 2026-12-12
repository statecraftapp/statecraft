import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findImageRefs,
  findImageRefsInAll,
  imageFileName,
  normaliseAssetsFolder,
  planImageCopies,
  rewriteImageSrcs,
} from '../handoffImages';

const LOCAL = 'http://127.0.0.1:3210/api/storage/kg2abc';
const jsx = `<div>
  <img src="${LOCAL}" alt="Logo" width={120} data-sc-image-id="kg2abc12345678" />
  <img data-src="x" src='http://127.0.0.1:3210/api/storage/two' data-sc-image-id='kg2two87654321'/>
  <img src="https://example.com/plain.png" alt="Not ours" />
  <img src="${LOCAL}" data-sc-image-id="kg2abc12345678" />
</div>`;

test('finds each image id once, with its current src', () => {
  assert.deepEqual(findImageRefs(jsx), [
    { storageId: 'kg2abc12345678', src: LOCAL },
    { storageId: 'kg2two87654321', src: 'http://127.0.0.1:3210/api/storage/two' },
  ]);
  assert.deepEqual(findImageRefs('<p>No images</p>'), []);
  assert.equal(findImageRefsInAll([jsx, jsx]).length, 2);
});

test('rewrites only the src of tags it has a path for', () => {
  const out = rewriteImageSrcs(jsx, new Map([['kg2abc12345678', 'public/images/logo-12345678.png']]));
  assert.equal(out.split('src="public/images/logo-12345678.png"').length - 1, 2);
  assert.ok(out.includes("src='http://127.0.0.1:3210/api/storage/two'"));
  assert.ok(out.includes('data-src="x"'));
  assert.ok(out.includes('https://example.com/plain.png'));
  assert.equal(rewriteImageSrcs(jsx, new Map()), jsx);
});

test('adds a src to a tag that has none', () => {
  const out = rewriteImageSrcs('<img data-sc-image-id="a1" />', new Map([['a1', 'assets/a.png']]));
  assert.equal(out, '<img src="assets/a.png" data-sc-image-id="a1" />');
});

test('accepts plain folders inside the repository only', () => {
  assert.equal(normaliseAssetsFolder(' ./public/images/ '), 'public/images');
  assert.equal(normaliseAssetsFolder('src/assets'), 'src/assets');
  for (const bad of ['', '/abs', '../up', 'a/../b', 'a//b', 'C:/x', '~/x', 'a\\b', '.git/x', '.', null, undefined]) {
    assert.equal(normaliseAssetsFolder(bad), null, String(bad));
  }
});

test('names copies from the upload name and the storage id', () => {
  assert.equal(
    imageFileName({ storageId: 'kg2abc12345678', fileName: 'My Logo (final).PNG', mime: 'image/png' }),
    'my-logo-final-12345678.png',
  );
  assert.equal(imageFileName({ storageId: 'zz99', fileName: '', mime: 'image/jpeg' }), 'image-zz99.jpg');
  assert.equal(imageFileName({ storageId: 'zz99', fileName: 'photo.jpeg', mime: 'application/x' }), 'photo-zz99.jpg');
});

test('plans copies and reports images Statecraft does not hold', () => {
  const plan = planImageCopies(
    findImageRefs(jsx),
    [{ storageId: 'kg2abc12345678', fileName: 'logo.png', mime: 'image/png', url: LOCAL }],
    'public/images',
  );
  assert.deepEqual(plan.copies, [
    { storageId: 'kg2abc12345678', path: 'public/images/logo-12345678.png', url: LOCAL },
  ]);
  assert.deepEqual(plan.missing, ['kg2two87654321']);
  assert.equal(plan.srcById.get('kg2abc12345678'), 'public/images/logo-12345678.png');
});
