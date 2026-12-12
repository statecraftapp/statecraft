// Helpers for bundles built with the repo's own bundler.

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
