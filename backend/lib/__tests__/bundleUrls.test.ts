import assert from 'node:assert/strict';
import test from 'node:test';
import type { StorageReader } from '../../../server/runtime/server';
import { bundleAssetUrlBuilder, bundleUrlsForWorker } from '../bundlePeers';
import type { Id } from '../../_generated/dataModel';

const storage = {
  getUrl: async (id: string) => `https://storage.example.com/${id}`,
} as unknown as StorageReader;

test('a multi-asset bundle gets an entry address its chunks resolve against', async () => {
  process.env.DS_ASSET_BASE_URL = 'https://site.example.com/';
  try {
    const urls = await bundleUrlsForWorker(storage, {
      _id: 'ds1',
      bundleStorageId: 'blob1' as Id<'_storage'>,
      bundleContentHash: 'abc',
      bundleEntryPath: 'bundle.js',
      bundleAssets: [{ path: 'bundle.js' }, { path: 'bundle.css' }, { path: 'assets/rolldown-runtime-X.js' }],
    });
    assert.equal(urls.bundleJsUrl, 'https://site.example.com/api/ds-assets/ds1/abc/bundle.js');
    assert.equal(urls.bundleCssUrl, 'https://site.example.com/api/ds-assets/ds1/abc/bundle.css');
    assert.equal(new URL('./assets/rolldown-runtime-X.js', urls.bundleJsUrl!).pathname, '/api/ds-assets/ds1/abc/assets/rolldown-runtime-X.js');
  } finally {
    delete process.env.DS_ASSET_BASE_URL;
  }
});

test('a single-file bundle keeps its storage address', async () => {
  const urls = await bundleUrlsForWorker(storage, {
    _id: 'ds1',
    bundleStorageId: 'blob1' as Id<'_storage'>,
    bundleCssStorageId: 'blob2' as Id<'_storage'>,
  });
  assert.equal(urls.bundleJsUrl, 'https://storage.example.com/blob1');
  assert.equal(urls.bundleCssUrl, 'https://storage.example.com/blob2');
  assert.equal(bundleAssetUrlBuilder({ _id: 'ds1' }), null);
});
