// Helpers for bundles built with the repo's own bundler.

import type { StorageReader } from '../../server/runtime/server';
import type { Id } from '../_generated/dataModel';

/**
 * Shared packages a bundle provides for its frames, as specifier to URL.
 *
 * A bundle built with the repo's own bundler ships React and the routers as
 * files under `peers/`, named after the specifier with `/` written as `__`:
 * `peers/react-dom__client.js` is `react-dom/client`. A frame's import map
 * points those specifiers at these files, so the frame runs the repo's own
 * React. Empty for a bundle from the built-in bundler.
 */
export function bundlePeerUrls(
  assets: { path: string }[],
  assetUrl: (path: string) => string,
): Record<string, string> {
  const peers: Record<string, string> = {};
  for (const { path } of assets) {
    const m = /^peers\/(.+)\.js$/.exec(path);
    if (m) peers[m[1].split('__').join('/')] = assetUrl(path);
  }
  return peers;
}

/** The fields of a design system row that say where its bundle is. */
export interface BundleLocation {
  _id: string;
  bundleStorageId?: Id<'_storage'>;
  bundleCssStorageId?: Id<'_storage'>;
  bundleContentHash?: string;
  bundleEntryPath?: string;
  bundleAssets?: { path: string }[];
}

/**
 * Builds the address of one asset of a multi-asset bundle:
 * `/api/ds-assets/<id>/<hash>/<path>`. Null for a single-file bundle.
 *
 * A multi-asset entry imports its chunks by relative address, such as
 * `./assets/rolldown-runtime-X.js`. Those resolve only against an entry URL
 * that has a path. A signed storage URL has none, so its chunks cannot be
 * found from it.
 */
export function bundleAssetUrlBuilder(
  ds: BundleLocation,
  base: string = process.env.DS_ASSET_BASE_URL ?? process.env.BACKEND_SITE_URL ?? '',
): ((path: string) => string) | null {
  if (!ds.bundleContentHash || !ds.bundleEntryPath) return null;
  const root = base.replace(/\/+$/, '');
  const hash = ds.bundleContentHash;
  return (path: string) => `${root}/api/ds-assets/${ds._id}/${hash}/${path}`;
}

/**
 * The bundle's JS and CSS addresses for the worker's render check. These are
 * the addresses the canvas and Play load, so relative chunks resolve the same
 * way.
 */
export async function bundleUrlsForWorker(
  storage: StorageReader,
  ds: BundleLocation,
): Promise<{ bundleJsUrl: string | null; bundleCssUrl: string | null }> {
  const assetUrl = bundleAssetUrlBuilder(ds);
  if (assetUrl && ds.bundleEntryPath) {
    const hasCss = (ds.bundleAssets ?? []).some((a) => a.path === 'bundle.css');
    return {
      bundleJsUrl: assetUrl(ds.bundleEntryPath),
      bundleCssUrl: hasCss ? assetUrl('bundle.css') : null,
    };
  }
  return {
    bundleJsUrl: ds.bundleStorageId ? await storage.getUrl(ds.bundleStorageId) : null,
    bundleCssUrl: ds.bundleCssStorageId ? await storage.getUrl(ds.bundleCssStorageId) : null,
  };
}
