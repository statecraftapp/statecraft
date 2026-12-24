/**
 * Registry of modules that ship as code inside the Statecraft host app
 * itself, exposed to YAML design systems via `source.kind: 'host'`. Two
 * shapes are supported:
 *
 *   1. **In-memory exports** (`exports` + `stylesheets`) — the resolver
 *      pulls components straight out of an already-loaded JS module. Used
 *      for tiny escape-hatch libraries that can't be packaged as a
 *      standalone ESM bundle.
 *   2. **Same-origin bundle** (`bundleUrl` + `bundleCssUrl`) — the resolver
 *      dynamic-imports a precompiled ESM bundle hosted under the app's
 *      origin (e.g. `/builtin-bundles/shadcn.js`). The bundle is the
 *      reference shape that the daemon's `kind: live` continuous-publish
 *      flow emits.
 *
 * The preferred path for bring-your-own design systems is `kind: live`
 * (the daemon continuously rebuilds and uploads a bundle to Backend
 * Storage); this host registry is only for bundles shipped by the
 * Statecraft app itself.
 *
 * Host-provided stylesheets are referenced from YAML as `host:<name>`,
 * which the resolver rewrites to the real (Vite-hashed) URL before passing
 * it to the preview iframe.
 */

export interface HostModule {
  /** In-memory ESM module — components are read directly from these exports. */
  exports?: Record<string, unknown>;
  /** Named host-stylesheets resolvable via the `host:<name>` URL scheme. */
  stylesheets?: Record<string, string>;
  /**
   * Same-origin URL to a precompiled ESM bundle. When set, the resolver
   * dynamic-imports it and reads components from the module's exports.
   */
  bundleUrl?: string;
  /**
   * Same-origin URL to the bundle's companion stylesheet. Auto-injected
   * into the iframe's frameStylesheets when present.
   */
  bundleCssUrl?: string;
}

export const HOST_MODULES: Record<string, HostModule> = {
  shadcn: {
    bundleUrl: '/builtin-bundles/shadcn.js',
    bundleCssUrl: '/builtin-bundles/shadcn.css',
  },
};

export const HOST_STYLESHEET_SCHEME = 'host:';

/**
 * Rewrite a `host:<module>/<name>` or `host:<name>` URL (scoped to the
 * given module) into the concrete URL registered by the host.
 */
export function resolveHostStylesheet(
  url: string,
  hostKey: string,
): string | undefined {
  if (!url.startsWith(HOST_STYLESHEET_SCHEME)) return url;
  const name = url.slice(HOST_STYLESHEET_SCHEME.length);
  const mod = HOST_MODULES[hostKey];
  if (!mod) return undefined;
  return mod.stylesheets?.[name];
}
