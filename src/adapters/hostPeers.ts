/**
 * Single source of truth for host peer dependencies (`src/adapters/host-peers.json`).
 * Shared by TypeScript and the Rust daemon (`daemon/core/src/importer/bundler.rs`),
 * validated by `scripts/check-peer-parity.ts`. All host peers load from same-origin
 * `/vendor/` (built by `vite.vendor-modules.ts`, enforced by `scripts/check-no-cdn.mjs`).
 * Consumers filter `PeerEntry` by `importmapUrl`, `externalSpec`, or `workerResolver`.
 */

import hostPeersManifest from './host-peers.json';

/**
 * How the worker render harness resolves a bare import inside a design-system bundle:
 * - `pinned-react`: return the harness's React instance (only `react` itself;
 *   other React packages resolve via `worker-node` at matching pinned versions).
 * - `pinned-vue`: return the harness's single Vue instance for `vue`,
 *   `@vue/runtime-dom`, and `@vue/runtime-core` together (Vue's vnode symbols
 *   use `Symbol()`, so duplicate copies break rendering; `@vue/shared` stays `worker-node`).
 * - `shim`: load from `services/journey-worker/src/peerShims.ts` (e.g. `next/*`).
 * - `worker-node`: resolve from `services/journey-worker/node_modules`.
 */
export type WorkerResolver = 'pinned-react' | 'pinned-vue' | 'shim' | 'worker-node';

export type PeerEntry = {
  /** Bare import specifier, e.g. `"clsx"` or `"@radix-ui/react-slot"`. */
  specifier: string;
  /**
   * URL the browser importmap maps this specifier to, or `null` if the
   * specifier isn't in any importmap (e.g. `scheduler`, hoisted transitively).
   */
  importmapUrl: string | null;
  /**
   * Specifier string passed to the bundler's `external` list, or `null` if
   * this entry isn't externalised. Usually equals `specifier`; nullable to
   * model importmap-only entries like `@ant-design/colors` (browser-only
   * convenience, not externalised because no DS bundle declares it as a
   * direct dep).
   */
  externalSpec: string | null;
  /**
   * If true, a design system's `peers:` block cannot override this entry.
   * Locked specifiers are ones where two module instances would break the
   * runtime contract (React identity, router context, Next shims).
   */
  locked: boolean;
  /** See {@link WorkerResolver}. */
  workerResolver: WorkerResolver;
  /**
   * Extra importmap entries that share this specifier's identity but appear
   * as distinct keys in the importmap, such as `react-dom/client`.
   */
  subpathEntries?: Record<string, string>;
  /**
   * Prefixes a design system's `peers:` may not repoint, such as `react/`.
   * They are not importmap keys. A prefix entry would send every unlisted
   * subpath somewhere, and the only copies Statecraft has are the files
   * listed above, so an unlisted subpath fails to resolve instead.
   */
  lockedPrefixes?: string[];
};

/**
 * Origin-relative URL for a vendor module served from this origin (built by
 * `vite.vendor-modules.ts`, which verifies `version`). Frame builders make it
 * absolute because WebKit srcdoc frames resolve importmaps against `about:srcdoc`.
 */
export function vendorUrl(name: string, version: string, file = 'index'): string {
  return `/vendor/${name}@${version}/${file}.js`;
}

/**
 * Default in-iframe Vue 3 runtime version, loaded from `host-peers.json` (shared with
 * the Rust daemon). `@vue/compiler-sfc` is pinned to this exact version because Vue's
 * compiler and runtime are version-locked; a DS's `vueVersion` overrides both together.
 */
export const DEFAULT_VUE_VERSION: string = hostPeersManifest.defaultVueVersion;

/**
 * Address of Statecraft's own Vue 3 runtime with the template compiler
 * (`vue/dist/vue.esm-browser.prod.js`) at `version`, or `null` when
 * Statecraft has no copy of that version. Only `DEFAULT_VUE_VERSION` ships.
 */
export function vueRuntimeUrl(version: string): string | null {
  return version === DEFAULT_VUE_VERSION ? vendorUrl('vue', version) : null;
}

/** Address of Statecraft's own `@vue/shared` at `version`, or `null`. */
export function vueSharedUrl(version: string): string | null {
  return version === DEFAULT_VUE_VERSION ? vendorUrl('@vue/shared', version) : null;
}

/**
 * Externalised specifiers whose importmap pin exports no `default`.
 * Shared with the Rust daemon's `scan_external_default_imports` check.
 */
export const EXTERNALS_WITHOUT_DEFAULT_EXPORT: readonly string[] =
  hostPeersManifest.externalsWithoutDefaultExport;

/**
 * React- and Vue-side host peers, loaded from `src/adapters/host-peers.json`.
 *
 * Every entry with an `externalSpec` needs an `importmapUrl`. The two fields
 * are halves of one contract: `externalSpec` tells the bundler "don't inline
 * this, the host provides it", and `importmapUrl` is the host providing it.
 * `scripts/check-peer-parity.ts` fails the build if the pair is ever split.
 */
export const HOST_PEERS: { react: PeerEntry[]; vue: PeerEntry[] } =
  hostPeersManifest.peers as { react: PeerEntry[]; vue: PeerEntry[] };

/**
 * Flatten a framework's peer list into the `{ specifier: url }` shape an
 * importmap consumer needs. Each entry's `importmapUrl` (if non-null) and
 * every key in its `subpathEntries` become flat top-level entries.
 *
 * Used by the Vite plugin that injects index.html's importmap, and by
 * `buildFrameImportmapEntries` below, which both frame srcdoc builders go
 * through. Centralising the loop keeps these callers from disagreeing about
 * details such as whether to include subpath entries (they all should).
 */
export function buildImportmapEntries(
  framework: 'react' | 'vue',
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of HOST_PEERS[framework]) {
    if (entry.importmapUrl !== null) {
      out[entry.specifier] = entry.importmapUrl;
    }
    if (entry.subpathEntries) {
      for (const [key, url] of Object.entries(entry.subpathEntries)) {
        out[key] = url;
      }
    }
  }
  return out;
}

/**
 * Importmap keys a design system may never repoint, for the framework given.
 *
 * A locked `PeerEntry` contributes its own specifier, every key in its
 * `subpathEntries` and every one of its `lockedPrefixes`. The prefixes
 * (`react/`, `react-dom/`) have to be matched as prefixes:
 * `react/jsx-runtime` is carried as its own `PeerEntry` with `locked: false`
 * (it is tracked for the externals list), so an exact-match check would let a
 * design system repoint it and load a second React — the precise failure the
 * locked list exists to prevent.
 */
function lockedImportmapKeys(framework: 'react' | 'vue'): {
  exact: Set<string>;
  prefixes: string[];
} {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of HOST_PEERS[framework]) {
    if (!entry.locked) continue;
    exact.add(entry.specifier);
    const own = entry.lockedPrefixes ?? [];
    for (const key of Object.keys(entry.subpathEntries ?? {})) {
      if (key.endsWith('/')) prefixes.push(key);
      else if (!own.some((p) => key.startsWith(p))) exact.add(key);
    }
    prefixes.push(...own);
  }
  return { exact, prefixes };
}

/**
 * Whether `specifier` names a host pin that must stay a singleton with the
 * host. Checked in two places that must agree: the YAML schema, which rejects
 * such a peer at validation time, and `buildFrameImportmapEntries` below,
 * which refuses to apply one that got through anyway.
 *
 * The union across both frameworks is deliberate. One `DesignSystemYaml`
 * schema serves React and Vue, and at validation time the framework is not
 * always settled — so a React design system cannot declare a peer named `vue`
 * either. Nothing legitimate wants to.
 */
export function lockedPeerKeys(): { exact: string[]; prefixes: string[] } {
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  for (const framework of ['react', 'vue'] as const) {
    const keys = lockedImportmapKeys(framework);
    for (const k of keys.exact) exact.add(k);
    for (const p of keys.prefixes) prefixes.add(p);
  }
  return { exact: [...exact].sort(), prefixes: [...prefixes].sort() };
}

export function isLockedPeerSpecifier(specifier: string): boolean {
  const { exact, prefixes } = lockedPeerKeys();
  if (exact.includes(specifier)) return true;
  return prefixes.some((p) => specifier.startsWith(p));
}

/**
 * Specifiers a `kind: live` bundle must externalise for `framework`.
 *
 * Only identity-critical singletons (React/Vue runtime, router context, Next
 * shims) are externalised; non-identity deps stay bundled at the repo's own
 * versions. Matches by locked importmap keys (exact + prefix) rather than
 * `entry.locked` so subpaths like `react/jsx-runtime` (resolved via the locked
 * `react/` prefix) are included.
 *
 * Checked against `daemon/core/src/importer/bundler.rs` by `scripts/check-peer-parity.ts`.
 */
export function liveBaselineExternals(framework: 'react' | 'vue'): string[] {
  const { exact, prefixes } = lockedImportmapKeys(framework);
  const out: string[] = [];
  for (const entry of HOST_PEERS[framework]) {
    if (entry.externalSpec === null) continue;
    const spec = entry.externalSpec;
    if (exact.has(spec) || prefixes.some((p) => spec.startsWith(p))) {
      out.push(spec);
    }
  }
  return out;
}

/**
 * The complement: externalised for a `kind: npm` bundle but inlined for a
 * `kind: live` one. Read by nothing at build time — it exists so the daemon's
 * unresolved-import message can say *why* a package that used to resolve
 * stopped resolving, and so `check-peer-parity` can assert the two halves
 * together still cover every `externalSpec` (a peer added to this file cannot
 * land in neither list and silently lose its message).
 */
export function droppedLiveExternals(framework: 'react' | 'vue'): string[] {
  const identity = new Set(liveBaselineExternals(framework));
  return HOST_PEERS[framework]
    .map((e) => e.externalSpec)
    .filter((s): s is string => s !== null && !identity.has(s));
}

/** A design system's own pin, from the YAML `peers:` block. */
export type DeclaredPeer = { specifier: string; url: string };

/**
 * Builds a state frame's importmap by merging the host baseline with the DS's `peers:`.
 * Locked host pins (singleton React/Vue runtimes, router context, Next shims) always win;
 * non-locked host pins yield to DS `peers:`. `alsoLocked` adds frame-injected non-negotiables
 * (`react-live`, `vueVersion` runtime), and `ownPeers` replaces host pins when a bundle ships its own.
 */
export function buildFrameImportmapEntries(
  framework: 'react' | 'vue',
  peers: ReadonlyArray<DeclaredPeer> | undefined,
  alsoLocked: Record<string, string> = {},
  ownPeers: Record<string, string> = {},
): Record<string, string> {
  const imports = buildImportmapEntries(framework);
  for (const [key, url] of Object.entries(alsoLocked)) imports[key] = url;

  for (const peer of peers ?? []) {
    if (isLockedPeerSpecifier(peer.specifier)) continue;
    if (peer.specifier in alsoLocked) continue;
    imports[peer.specifier] = peer.url;
  }
  return applyOwnPeers(imports, ownPeers);
}

/**
 * Makes origin-relative importmap URLs (`/vendor/...`, `/canvas-shims/...`)
 * absolute on `origin` because WebKit srcdoc frames resolve against `about:srcdoc`.
 */
export function absoluteImportmapUrls(
  imports: Record<string, string>,
  origin: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [specifier, url] of Object.entries(imports)) {
    out[specifier] = url.startsWith('/') && !url.startsWith('//') ? origin + url : url;
  }
  return out;
}

/**
 * Points the importmap at packages a bundle ships itself (e.g. its own React/Vue),
 * replacing host pins including locked ones so the frame has a single runtime.
 * Also deletes `${specifier}/` prefix keys so unlisted subpaths don't load a second
 * runtime; remaining host subpath files import the bare specifier and reach the bundle's copy.
 */
export function applyOwnPeers(
  imports: Record<string, string>,
  ownPeers: Record<string, string>,
): Record<string, string> {
  if (Object.keys(ownPeers).length === 0) return imports;
  for (const [specifier, url] of Object.entries(ownPeers)) {
    imports[specifier] = url;
    delete imports[`${specifier}/`];
  }
  return imports;
}
