import type {
  DesignSystemAdapter,
  DevServerInfo,
  ComponentDefinition,
  ColorToken,
  LengthToken,
  DesignSystemTokens,
  PropSchema,
  TypographyStyle,
  ThemeMode,
  ReactIframeLoad,
  ReactProviderSpec,
  ReactCssWrapperSpec,
} from '../types/designSystem';
import { HOST_MODULES, HOST_STYLESHEET_SCHEME } from './hostModules';
import {
  TOKEN_CSS_PREFIX,
  cssVarSuffix,
  isSelfReferentialTokenValue,
} from './tokenCssPrefixes';
import type { DesignSystemYaml } from './yamlSchema';
import {
  ResolveError,
  SCOPE_ALIAS_RE,
  buildEsmShUrl,
  computeBaseExternals,
} from './resolverShared';
export type { ResolveErrorHint } from './resolverShared';
export { ResolveError, formatResolveErrorHint } from './resolverShared';

function tokenMapToList<T extends { name: string; value: string }>(
  map: Record<string, string> | undefined,
): T[] | undefined {
  if (!map) return undefined;
  const entries = Object.entries(map);
  if (entries.length === 0) return undefined;
  return entries.map(([name, value]) => ({ name, value }) as T);
}

// Prefix map + suffix sanitiser now live in `./tokenCssPrefixes` so the
// journey-worker can import the same definitions (issue #164). See that file.

// Every non-colorsDark token category that participates in the runtime
// `DesignSystemTokens` list. `colorsDark` is a parallel override, not a
// standalone list consumable by the PropertiesPanel.
const TOKEN_CATEGORIES = Object.keys(TOKEN_CSS_PREFIX) as Array<
  keyof typeof TOKEN_CSS_PREFIX
>;

function tokensFromYaml(
  overlay: DesignSystemYaml['tokens'],
): DesignSystemTokens | undefined {
  const out: DesignSystemTokens = {};
  let hasAny = false;
  const colors = tokenMapToList<ColorToken>(overlay.colors);
  if (colors) { out.colors = colors; hasAny = true; }
  const colorsDark = tokenMapToList<ColorToken>(overlay.colorsDark);
  if (colorsDark) { out.colorsDark = colorsDark; hasAny = true; }
  for (const cat of TOKEN_CATEGORIES) {
    if (cat === 'colors') continue; // handled above
    const list = tokenMapToList<LengthToken>(
      overlay[cat as keyof DesignSystemYaml['tokens']] as
        | Record<string, string>
        | undefined,
    );
    if (list) {
      (out as Record<string, LengthToken[]>)[cat] = list;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

// Escape `}` so an entry value like `calc(var(--foo) * 1)` doesn't terminate
// the outer CSS block early. (Values with `;` or newlines are also clamped.)
function cssVarValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/;\s*$/, '').trim();
}

function buildVarBlock(
  selector: string,
  entries: Array<{ suffix: string; prefix: string; value: string }>,
): string {
  if (entries.length === 0) return '';
  const lines = entries.map((e) => `  ${e.prefix}${e.suffix}: ${cssVarValue(e.value)};`);
  return `${selector} {\n${lines.join('\n')}\n}`;
}

// Emit the shadcn CSS-variable contract under :root + [data-theme="dark"],
// using the same selectors as `tokensCssFromYaml`'s colorsDark block. Names
// pass through with a leading `--` so authors can write either `background`
// or `--background` in YAML and both resolve to `--background: <value>`.
function shadcnThemeCssFromYaml(
  theme: DesignSystemYaml['shadcnTheme'],
): string | undefined {
  function emit(selector: string, vars: Record<string, string>): string {
    const entries = Object.entries(vars);
    if (entries.length === 0) return '';
    const lines = entries
      .map(([rawName, rawValue]) => {
        const name = rawName.startsWith('--') ? rawName : `--${rawName}`;
        return { name, value: rawValue };
      })
      // Same drop as `tokensCssFromYaml`, for the same reason (issue #301).
      .filter((e) => !isSelfReferentialTokenValue(e.name, e.value))
      .map((e) => `  ${e.name}: ${cssVarValue(e.value)};`);
    if (lines.length === 0) return '';
    return `${selector} {\n${lines.join('\n')}\n}`;
  }
  const light = emit(':root', theme.light);
  const dark = emit('[data-theme="dark"]', theme.dark);
  const out = [light, dark].filter(Boolean).join('\n');
  return out || undefined;
}

// A self-referential entry is dropped rather than emitted (issue #301): it
// resolves to nothing AND overrides the design system's own declaration at
// `:root`, so emitting it deletes the value the author was trying to pass
// through. Dropping leaves the DS's real value standing, which is what they
// wanted. `validateForCli` reports the same entries so it is not silent.
//
// **Each entry is asked about itself.** The first version collected the
// offending *property names* into a set and tested membership, which cannot
// distinguish `colors` from `colorsDark`: they share the `--color-` prefix by
// design, so one self-referential dark entry deleted the healthy light
// declaration of the same name and the token vanished from `:root` entirely —
// the failure this drop exists to prevent, caused by the drop. Per-entry is
// also what `shadcnThemeCssFromYaml` does, so the two now read the same.
// Exported for `scripts/check-token-self-reference.mjs`, which asserts the
// light/dark half of the drop that a unit of `findSelfReferentialTokens` alone
// cannot reach.
export function tokensCssFromYaml(
  overlay: DesignSystemYaml['tokens'],
): string | undefined {
  const rootEntries: Array<{ suffix: string; prefix: string; value: string }> = [];
  for (const cat of TOKEN_CATEGORIES) {
    const map = overlay[cat as keyof DesignSystemYaml['tokens']] as
      | Record<string, string>
      | undefined;
    if (!map) continue;
    const prefix = TOKEN_CSS_PREFIX[cat];
    for (const [name, value] of Object.entries(map)) {
      const suffix = cssVarSuffix(name);
      if (!suffix) continue;
      if (isSelfReferentialTokenValue(`${prefix}${suffix}`, value)) continue;
      rootEntries.push({ suffix, prefix, value });
    }
  }

  const darkEntries: Array<{ suffix: string; prefix: string; value: string }> = [];
  if (overlay.colorsDark) {
    for (const [name, value] of Object.entries(overlay.colorsDark)) {
      const suffix = cssVarSuffix(name);
      if (!suffix) continue;
      const property = `${TOKEN_CSS_PREFIX.colors}${suffix}`;
      if (isSelfReferentialTokenValue(property, value)) continue;
      darkEntries.push({ suffix, prefix: TOKEN_CSS_PREFIX.colors, value });
    }
  }

  const rootBlock = buildVarBlock(':root', rootEntries);
  const darkBlock = buildVarBlock('[data-theme="dark"]', darkEntries);
  const out = [rootBlock, darkBlock].filter(Boolean).join('\n');
  return out || undefined;
}

// Convert a stylesheet URL into something the iframe can actually fetch.
// srcdoc iframes have `about:srcdoc` as their base URL, so root-relative
// paths (`/builtin-bundles/shadcn.css`) don't resolve. Prefix those with
// the host origin at adapter resolve time. Absolute URLs (`https://…`,
// `host:…`) pass through unchanged; the host: scheme is rewritten later
// by the host source path. `bundle-css:<storageId>` entries get rewritten
// here too when a resolved URL is available; unresolved bundle-css refs
// are dropped since they'd 404 otherwise.
function absolutizeIframeUrl(url: string, resolvedBundleCss: string | null): string {
  if (url.startsWith('bundle-css:')) {
    return resolvedBundleCss ?? '';
  }
  if (url.startsWith('/') && typeof window !== 'undefined') {
    return `${window.location.origin}${url}`;
  }
  return url;
}

function stringsFrom(
  yaml: DesignSystemYaml,
  resolvedBundleCss: string | null = null,
): {
  frameStylesheets: string[] | undefined;
  frameGlobalCss: string | undefined;
  frameTailwind: DesignSystemAdapter['frameTailwind'];
  frameFonts: DesignSystemAdapter['frameFonts'];
} {
  const frameStylesheets = yaml.stylesheets.length > 0
    ? yaml.stylesheets
        .map((u) => absolutizeIframeUrl(u, resolvedBundleCss))
        .filter((u) => u.length > 0)
    : undefined;
  const frameGlobalCss = yaml.globalCss.trim() ? yaml.globalCss : undefined;
  const render = yaml.tailwind.render;
  const frameTailwind = render?.enabled
    ? {
        enabled: true,
        config: Object.keys(render.config).length > 0 ? render.config : undefined,
        customCss: render.customCss.trim() ? render.customCss : undefined,
      }
    : undefined;
  const frameFonts = yaml.fonts.length > 0 ? yaml.fonts : undefined;
  return {
    frameStylesheets: frameStylesheets && frameStylesheets.length > 0 ? frameStylesheets : undefined,
    frameGlobalCss,
    frameTailwind,
    frameFonts,
  };
}

/// Build a Vue adapter whose JS bundle the iframe will load on boot
/// (instead of the parent realm). React-only fields (ThemeWrapper,
/// providers, frameComponent) are left undefined. The Vue iframe path
/// extracts `frameComponent` from the loaded bundle itself; see
/// `buildVueFrameSrcdoc.ts:VUE_BOOTSTRAP_MODULE`.
interface VueIframeAdapterInputs {
  adapterId: string;
  builtinKey?: string;
  displayName: string;
  /** System-level design docs (`docs:`), threaded through to the adapter. */
  docs?: string;
  bundleJsUrl: string;
  scopeNames: readonly string[];
  scopeNamespace?: string;
  components: ComponentDefinition[];
  typography?: TypographyStyle[];
  tokens?: DesignSystemTokens;
  themeModes: ThemeMode[];
  fallbackProps?: PropSchema[];
  frameExtras: ReturnType<typeof stringsFrom>;
  frameTokensCss: string | undefined;
  /** Optional exact Vue version (`vueVersion:`) → iframe runtime URL. */
  vueVersion?: string;
  /** DS-declared peers (YAML `peers:`) → iframe importmap entries. */
  peers?: readonly { specifier: string; url: string }[];
  ownPeers?: Record<string, string>;
  preambles?: string[];
  devServerOrigin?: string;
}
function buildVueIframeAdapter(input: VueIframeAdapterInputs): DesignSystemAdapter {
  return {
    id: input.adapterId,
    builtinKey: input.builtinKey,
    name: input.displayName,
    docs: input.docs,
    framework: 'vue',
    scope: {},
    themeModes: input.themeModes,
    fallbackProps: input.fallbackProps,
    components: input.components,
    typography: input.typography ?? [],
    tokens: input.tokens,
    frameStylesheets: input.frameExtras.frameStylesheets,
    frameGlobalCss: input.frameExtras.frameGlobalCss,
    frameTokensCss: input.frameTokensCss,
    frameFonts: input.frameExtras.frameFonts,
    frameTailwind: input.frameExtras.frameTailwind,
    vueIframeLoad: {
      bundleJsUrl: input.bundleJsUrl,
      scopeNames: [...input.scopeNames],
      scopeNamespace: input.scopeNamespace,
      vueVersion: input.vueVersion,
      peers:
        input.peers && input.peers.length > 0
          ? input.peers.map((p) => ({ specifier: p.specifier, url: p.url }))
          : undefined,
      ownPeers: input.ownPeers && Object.keys(input.ownPeers).length > 0 ? input.ownPeers : undefined,
      preambles: input.preambles && input.preambles.length > 0 ? input.preambles : undefined,
      devServerOrigin: input.devServerOrigin,
    },
  };
}

/// Build a React adapter whose JS bundle (and any `additionalModules`) the
/// iframe loads on boot inside its own realm (see `buildReactFrameSrcdoc.ts`).
/// No design-system module is ever dynamically imported into the host page.
interface ReactIframeAdapterInputs {
  adapterId: string;
  builtinKey?: string;
  displayName: string;
  bundleJsUrl: string;
  yaml: DesignSystemYaml;
  baseExternals: string[];
  assetsMap: Record<string, string>;
  assetsScope: Record<string, unknown>;
  fallbackProps?: PropSchema[];
  frameExtras: ReturnType<typeof stringsFrom>;
  frameTokensCss: string | undefined;
  declaredModes: ThemeMode[];
  frameStylesheetsOverride?: string[];
  ownPeers?: Record<string, string>;
  preambles?: string[];
  devServerOrigin?: string;
}
function buildReactIframeAdapter(input: ReactIframeAdapterInputs): DesignSystemAdapter {
  return {
    id: input.adapterId,
    builtinKey: input.builtinKey,
    name: input.displayName,
    docs: input.yaml.docs,
    framework: 'react',
    scope: input.assetsScope,
    ThemeWrapper: undefined,
    frameComponent: undefined,
    themeModes: input.declaredModes,
    fallbackProps: input.fallbackProps,
    components: input.yaml.components as ComponentDefinition[],
    typography: (input.yaml.typography ?? []) as TypographyStyle[],
    tokens: tokensFromYaml(input.yaml.tokens),
    frameStylesheets:
      input.frameStylesheetsOverride && input.frameStylesheetsOverride.length > 0
        ? input.frameStylesheetsOverride
        : input.frameExtras.frameStylesheets,
    frameGlobalCss: input.frameExtras.frameGlobalCss,
    frameTokensCss: input.frameTokensCss,
    frameFonts: input.frameExtras.frameFonts,
    frameTailwind: input.frameExtras.frameTailwind,
    reactIframeLoad: buildReactIframeLoad({
      yaml: input.yaml,
      baseExternals: input.baseExternals,
      assetsMap: input.assetsMap,
      bundleJsUrl: input.bundleJsUrl,
      ownPeers: input.ownPeers,
      preambles: input.preambles,
      devServerOrigin: input.devServerOrigin,
    }),
  };
}

type CssComponentSpec = NonNullable<DesignSystemYaml['components'][number]['cssMapping']>;

// For Vue `kind: css` projects, emit a serialisable spec that the Vue iframe's
// bootstrap module materialises into a Vue component using its own
// `defineComponent` + `h` (see buildVueFrameSrcdoc.ts).
export interface VueCssWrapperSpec {
  __scKind: 'css-wrapper-vue';
  tagName: string;
  tag: string;
  defaultClass?: string;
  variants: Record<string, string | Record<string, string>>;
  slots: Array<{ name: string; tag: string; className?: string }>;
}

function makeVueCssWrapperSpec(tagName: string, mapping: CssComponentSpec): VueCssWrapperSpec {
  const { tag, defaultClass, variants = {}, slots } = mapping;
  return {
    __scKind: 'css-wrapper-vue',
    tagName,
    tag,
    defaultClass,
    variants: variants as Record<string, string | Record<string, string>>,
    slots: slots.map((s) => ({ name: s.name, tag: s.tag, className: s.className })),
  };
}

function buildVueCssScope(
  components: DesignSystemYaml['components'],
  namespaceAlias?: string,
): Record<string, unknown> {
  const entries: Record<string, unknown> = {};
  for (const comp of components) {
    if (!comp.cssMapping) continue;
    if (comp.tagName in entries) {
      throw new ResolveError(
        `Duplicate component "${comp.tagName}" in css-source design system.`,
      );
    }
    entries[comp.tagName] = makeVueCssWrapperSpec(comp.tagName, comp.cssMapping);
  }
  if (namespaceAlias) {
    return { [namespaceAlias]: entries };
  }
  return entries;
}

// --- Serialisable scope payload for the in-iframe React runtime ---
//
// Builds the `reactIframeLoad` data the React state frame uses to reconstruct
// scope + providers inside its own realm (`buildReactFrameSrcdoc.ts`).
// Everything here is plain JSON: URLs, names and YAML specs, with no live
// module references, so a resolved `DesignSystemAdapter` can be structured-
// cloned across `MessagePort` to `canvas.*` without evaluating a single DS
// module on the editor origin (issue #311).

function buildReactCssWrapperSpecs(
  components: DesignSystemYaml['components'],
): ReactCssWrapperSpec[] {
  const seen = new Set<string>();
  const out: ReactCssWrapperSpec[] = [];
  for (const comp of components) {
    if (!comp.cssMapping) continue;
    if (seen.has(comp.tagName)) {
      throw new ResolveError(
        `Duplicate component "${comp.tagName}" in css-source design system.`,
      );
    }
    seen.add(comp.tagName);
    const m = comp.cssMapping;
    out.push({
      __scKind: 'css-wrapper-react',
      tagName: comp.tagName,
      tag: m.tag,
      defaultClass: m.defaultClass,
      variants: (m.variants ?? {}) as Record<string, string | Record<string, string>>,
      slots: (m.slots ?? []).map((s) => ({ name: s.name, tag: s.tag, className: s.className })),
    });
  }
  return out;
}

function reactAdditionalModuleLoads(
  mods: DesignSystemYaml['additionalModules'],
  baseExternals: string[],
): NonNullable<ReactIframeLoad['additionalModules']> {
  return mods.map((m) => ({
    url: buildEsmShUrl(m.npm, m.version, {
      subpath: m.subpath,
      external: [...baseExternals, ...m.external],
      deps: m.deps,
    }),
    scopeNames: [...m.scope],
    scopeNamespace: m.scopeNamespace,
  }));
}

function buildReactIframeLoad(args: {
  yaml: DesignSystemYaml;
  baseExternals: string[];
  assetsMap: Record<string, string>;
  bundleJsUrl?: string;
  cssWrappers?: ReactCssWrapperSpec[];
  ownPeers?: Record<string, string>;
  preambles?: string[];
  devServerOrigin?: string;
}): ReactIframeLoad {
  const { yaml, baseExternals, assetsMap, bundleJsUrl, cssWrappers, ownPeers, preambles, devServerOrigin } = args;
  return {
    devServerOrigin,
    ownPeers: ownPeers && Object.keys(ownPeers).length > 0 ? ownPeers : undefined,
    preambles: preambles && preambles.length > 0 ? preambles : undefined,
    bundleJsUrl,
    scopeNames: [...yaml.scope],
    scopeNamespace: yaml.scopeNamespace,
    providers: yaml.providers.length > 0 ? (yaml.providers as ReactProviderSpec[]) : undefined,
    additionalModules:
      yaml.additionalModules.length > 0
        ? reactAdditionalModuleLoads(yaml.additionalModules, baseExternals)
        : undefined,
    cssWrappers: cssWrappers && cssWrappers.length > 0 ? cssWrappers : undefined,
    assets: Object.keys(assetsMap).length > 0 ? assetsMap : undefined,
    peers: yaml.peers.length > 0
      ? yaml.peers.map((p) => ({ specifier: p.specifier, url: p.url }))
      : undefined,
  };
}

function boundScopeName(entry: string): string {
  const m = SCOPE_ALIAS_RE.exec(entry);
  return m ? m[2] : entry;
}

/**
 * Identifier names bound into a state's render scope for `adapter`.
 *
 * Because no design-system module is evaluated in the host page, `adapter.scope`
 * holds only plain-JSON assets or Vue CSS wrapper specs; the real export names
 * live on `reactIframeLoad` / `vueIframeLoad`. Surfaces that inspect the bind
 * list (the Components panel's empty-catalog callout, the in-app chat prompt,
 * and runtime error hints) read it through here.
 */
export function adapterScopeNames(adapter: DesignSystemAdapter): string[] {
  const out = new Set<string>();
  const addAll = (entries?: readonly string[]) => {
    if (!entries) return;
    for (const e of entries) out.add(boundScopeName(e));
  };
  if (adapter.reactIframeLoad) {
    const r = adapter.reactIframeLoad;
    addAll(r.scopeNames);
    if (r.scopeNamespace) out.add(r.scopeNamespace);
    for (const am of r.additionalModules ?? []) {
      addAll(am.scopeNames);
      if (am.scopeNamespace) out.add(am.scopeNamespace);
    }
    for (const w of r.cssWrappers ?? []) out.add(w.tagName);
  }
  if (adapter.vueIframeLoad) {
    addAll(adapter.vueIframeLoad.scopeNames);
    if (adapter.vueIframeLoad.scopeNamespace) out.add(adapter.vueIframeLoad.scopeNamespace);
  }
  for (const key of Object.keys(adapter.scope ?? {})) {
    if (key === 'assets' && adapter.reactIframeLoad?.assets) continue;
    out.add(key);
  }
  return Array.from(out);
}

const SAME_ORIGIN_PATH_PREFIXES = ['/builtin-bundles/', '/canvas-shims/', '/api/ds-assets/'];

function rebaseSameOriginUrl(
  url: string,
  targetOrigin: string,
  sourceOrigin?: string,
): string {
  if (url.startsWith('/')) {
    return `${targetOrigin}${url}`;
  }
  try {
    const parsed = new URL(url);
    const matchesSameOriginPrefix = SAME_ORIGIN_PATH_PREFIXES.some((p) =>
      parsed.pathname.startsWith(p),
    );
    if (matchesSameOriginPrefix && (!sourceOrigin || parsed.origin === sourceOrigin)) {
      return `${targetOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // Leave non-URLs (e.g. unresolved schemes) untouched.
  }
  return url;
}

/**
 * Rebase host-served asset URLs (`/builtin-bundles/*`, `/canvas-shims/*`,
 * `/api/ds-assets/*`) on an adapter that was resolved on `sourceOrigin`
 * (`editor.*`) so a preview surface on `targetOrigin` (`canvas.*`) fetches
 * them same-origin from itself rather than cross-origin from the editor.
 */
export function rebaseAdapterToOrigin(
  adapter: DesignSystemAdapter,
  targetOrigin: string,
  sourceOrigin?: string,
): DesignSystemAdapter {
  const frameStylesheets = adapter.frameStylesheets?.map((u) =>
    rebaseSameOriginUrl(u, targetOrigin, sourceOrigin),
  );
  const reactIframeLoad = adapter.reactIframeLoad
    ? {
        ...adapter.reactIframeLoad,
        bundleJsUrl: adapter.reactIframeLoad.bundleJsUrl
          ? rebaseSameOriginUrl(adapter.reactIframeLoad.bundleJsUrl, targetOrigin, sourceOrigin)
          : undefined,
        ownPeers: adapter.reactIframeLoad.ownPeers
          ? Object.fromEntries(
              Object.entries(adapter.reactIframeLoad.ownPeers).map(([spec, url]) => [
                spec,
                rebaseSameOriginUrl(url, targetOrigin, sourceOrigin),
              ]),
            )
          : undefined,
      }
    : undefined;
  const vueIframeLoad = adapter.vueIframeLoad
    ? {
        ...adapter.vueIframeLoad,
        bundleJsUrl: rebaseSameOriginUrl(
          adapter.vueIframeLoad.bundleJsUrl,
          targetOrigin,
          sourceOrigin,
        ),
      }
    : undefined;
  return {
    ...adapter,
    frameStylesheets,
    reactIframeLoad,
    vueIframeLoad,
  };
}

/**
 * Caller-supplied bundle URL resolver. Called when `source.kind === 'live'`,
 * i.e. the design system is published by the engineer's daemon to Convex
 * storage. The resolver itself has no Convex handle, so the frontend passes
 * in a callback that hits `designSystems.getBundleUrls` for the given design
 * system row.
 *
 * Returning `{ js: null }` when the caller knows there's no bundle lets the
 * resolver fall back to a clear error; returning null for `css` is normal
 * (JS-only bundles are allowed).
 */
export type BundleUrlFetcher = (
  designSystemId: string,
) => Promise<{
  js: string | null;
  css: string | null;
  /** Packages the bundle provides itself, as specifier to URL. See `ReactIframeLoad.ownPeers`. */
  peers?: Record<string, string>;
  /** Dev servers to try in order: the user's own desktop app's, then the team
   * server's. */
  devServers?: DevServerInfo[];
  /** The id the dev servers report, when the caller's `convexId` is not the
   * design system's id (the public play viewer). */
  designSystemId?: string;
}>;

/**
 * Whether this machine can reach the design system's dev server. The server
 * runs on the machine with the repo and listens on 127.0.0.1, so on any other
 * machine the request fails, or reaches something else, and frames use the
 * published bundle.
 */
async function devServerReachable(root: string, designSystemId: string): Promise<boolean> {
  try {
    const res = await fetch(`${root}__statecraft/design-system`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { designSystemId?: string };
    return body.designSystemId === designSystemId;
  } catch {
    return false;
  }
}

export async function resolveCustomAdapter(
  yaml: DesignSystemYaml,
  convexId: string,
  displayName: string,
  builtinKey?: string,
  fetchBundleUrls?: BundleUrlFetcher,
  framework: 'react' | 'vue' = 'react',
): Promise<DesignSystemAdapter> {
  // Never import design-system bundles or `additionalModules` here. Every
  // module URL (`npm`, `live`, `host`, and `additionalModules`) is recorded as
  // plain data on `reactIframeLoad` / `vueIframeLoad` and imported only inside
  // the isolated frame realm on `canvas.*` or `play.*` (issue #311).
  const isLocalSource = yaml.source.kind === 'live';
  let resolvedBundleJs: string | null = null;
  let resolvedBundleCss: string | null = null;
  let resolvedBundlePeers: Record<string, string> = {};
  let resolvedPreambles: string[] | undefined;
  let resolvedDevServerOrigin: string | undefined;
  if (isLocalSource) {
    if (!fetchBundleUrls) {
      throw new ResolveError(
        `Design system "${displayName}" is kind: live but the host app did not provide a bundle URL resolver.`,
      );
    }
    const fetched = await fetchBundleUrls(convexId);
    resolvedBundleJs = fetched.js;
    resolvedBundleCss = fetched.css;
    resolvedBundlePeers = fetched.peers ?? {};
    // On the machine that has the repo, load everything from the repo's own
    // dev server: its React or Vue, its components and its CSS, kept current
    // by the dev server's hot updates. The dev server injects the CSS itself.
    // On a team server the dev server is behind the server's proxy, at a
    // signed path on this page's own address.
    // The first dev server this browser can reach wins.
    for (const dev of fetched.devServers ?? []) {
      const devOrigin = dev.basePath ? (typeof window === 'undefined' ? '' : window.location.origin) : dev.origin;
      if (!devOrigin) continue;
      const devRoot = devOrigin + (dev.basePath ?? '/');
      if (!(await devServerReachable(devRoot, fetched.designSystemId ?? convexId))) continue;
      resolvedBundleJs = devOrigin + dev.entry;
      resolvedBundleCss = null;
      resolvedBundlePeers = Object.fromEntries(dev.peers.map((p) => [p.specifier, devOrigin + p.path]));
      resolvedPreambles = dev.preambles.map((p) => devOrigin + p);
      resolvedDevServerOrigin = devRoot.replace(/\/$/, '');
      break;
    }
    if (!resolvedBundleJs) {
      throw new ResolveError(
        `"${displayName}" hasn't been published yet — the engineer's daemon needs to do its first build before the canvas can render.`,
      );
    }
  }

  const frameExtras = stringsFrom(yaml, resolvedBundleCss);

  // Auto-inject the bundle's CSS into frameStylesheets when the source
  // is `kind: live` and the YAML didn't list `bundle-css:` explicitly.
  if (
    isLocalSource &&
    resolvedBundleCss &&
    (!frameExtras.frameStylesheets ||
      !frameExtras.frameStylesheets.includes(resolvedBundleCss))
  ) {
    frameExtras.frameStylesheets = [
      resolvedBundleCss,
      ...(frameExtras.frameStylesheets ?? []),
    ];
  }

  const fallbackProps: PropSchema[] | undefined =
    yaml.fallbackProps.length > 0 ? (yaml.fallbackProps as PropSchema[]) : undefined;

  const typography = (yaml.typography ?? []) as TypographyStyle[];
  const adapterId = builtinKey ?? convexId;
  const baseExternals = computeBaseExternals(yaml.peers);
  const frameTokensCss = [
    tokensCssFromYaml(yaml.tokens),
    shadcnThemeCssFromYaml(yaml.shadcnTheme),
  ]
    .filter((s): s is string => Boolean(s))
    .join('\n') || undefined;

  const declaredModes: ThemeMode[] = yaml.themeModes.length > 0
    ? (yaml.themeModes as ThemeMode[])
    : (['light'] as ThemeMode[]);

  const assetsMap: Record<string, string> = {};
  for (const a of yaml.assets) assetsMap[a.name] = a.url;
  const assetsScope: Record<string, unknown> = yaml.assets.length > 0
    ? { assets: assetsMap }
    : {};

  if (yaml.source.kind === 'none') {
    return {
      id: adapterId,
      builtinKey,
      name: displayName,
      docs: yaml.docs,
      framework,
      scope: assetsScope,
      reactIframeLoad:
        framework === 'react'
          ? buildReactIframeLoad({ yaml, baseExternals, assetsMap })
          : undefined,
      themeModes: declaredModes,
      components: yaml.components as ComponentDefinition[],
      tokens: tokensFromYaml(yaml.tokens),
      fallbackProps,
      typography,
      frameStylesheets: frameExtras.frameStylesheets,
      frameGlobalCss: frameExtras.frameGlobalCss,
      frameTokensCss,
      frameFonts: frameExtras.frameFonts,
      frameTailwind: frameExtras.frameTailwind,
    };
  }

  if (yaml.source.kind === 'css') {
    const scope =
      framework === 'vue'
        ? { ...buildVueCssScope(yaml.components, yaml.scopeNamespace), ...assetsScope }
        : assetsScope;
    const cssWrappers =
      framework === 'react' ? buildReactCssWrapperSpecs(yaml.components) : undefined;
    return {
      id: adapterId,
      builtinKey,
      name: displayName,
      docs: yaml.docs,
      framework,
      scope,
      reactIframeLoad:
        framework === 'react'
          ? buildReactIframeLoad({
              yaml,
              baseExternals,
              assetsMap,
              cssWrappers,
            })
          : undefined,
      themeModes: declaredModes,
      components: yaml.components as ComponentDefinition[],
      tokens: tokensFromYaml(yaml.tokens),
      fallbackProps,
      typography,
      frameStylesheets: frameExtras.frameStylesheets,
      frameGlobalCss: frameExtras.frameGlobalCss,
      frameTokensCss,
      frameFonts: frameExtras.frameFonts,
      frameTailwind: frameExtras.frameTailwind,
    };
  }

  if (yaml.source.kind === 'host') {
    const hostKey = yaml.source.host;
    const hostMod = HOST_MODULES[hostKey];
    if (!hostMod) {
      throw new ResolveError(
        `Unknown host module "${hostKey}". Available: ${Object.keys(HOST_MODULES).join(', ') || '(none)'}.`,
      );
    }
    const pkgLabel = `host:${hostKey}`;

    if (
      hostMod.bundleCssUrl &&
      (!frameExtras.frameStylesheets ||
        !frameExtras.frameStylesheets.includes(hostMod.bundleCssUrl))
    ) {
      const sheetUrl = absolutizeIframeUrl(hostMod.bundleCssUrl, null);
      frameExtras.frameStylesheets = [
        sheetUrl,
        ...(frameExtras.frameStylesheets ?? []),
      ];
    }

    const resolvedSheets = (frameExtras.frameStylesheets ?? []).map((url) => {
      if (!url.startsWith(HOST_STYLESHEET_SCHEME)) return url;
      const name = url.slice(HOST_STYLESHEET_SCHEME.length);
      const concrete = hostMod.stylesheets?.[name];
      if (!concrete) {
        const available = Object.keys(hostMod.stylesheets ?? {}).join(', ') || '(none)';
        throw new ResolveError(
          `Host stylesheet "${url}" not registered under ${pkgLabel}. Available: ${available}.`,
        );
      }
      return absolutizeIframeUrl(concrete, null);
    });

    if (!hostMod.bundleUrl) {
      throw new ResolveError(
        `Host module "${hostKey}" has no bundleUrl — registry entry is malformed.`,
      );
    }
    if (framework === 'vue') {
      throw new ResolveError(
        `Host bundle "${hostKey}" is React-only; cannot load it into a Vue project.`,
      );
    }
    const hostBundleUrl = typeof window !== 'undefined'
      ? new URL(hostMod.bundleUrl, window.location.origin).href
      : hostMod.bundleUrl;
    return buildReactIframeAdapter({
      adapterId,
      builtinKey,
      displayName,
      bundleJsUrl: hostBundleUrl,
      yaml,
      baseExternals,
      assetsMap,
      assetsScope,
      fallbackProps,
      frameExtras,
      frameTokensCss,
      declaredModes,
      frameStylesheetsOverride: resolvedSheets,
    });
  }

  if (yaml.source.kind === 'live') {
    const url = resolvedBundleJs as string;

    if (framework === 'vue') {
      return buildVueIframeAdapter({
        adapterId,
        builtinKey,
        displayName,
        bundleJsUrl: url,
        scopeNames: yaml.scope,
        scopeNamespace: yaml.scopeNamespace,
        docs: yaml.docs,
        components: yaml.components as ComponentDefinition[],
        typography,
        tokens: tokensFromYaml(yaml.tokens),
        themeModes: declaredModes,
        fallbackProps,
        frameExtras,
        frameTokensCss,
        vueVersion: yaml.vueVersion,
        peers: yaml.peers,
        ownPeers: resolvedBundlePeers,
        preambles: resolvedPreambles,
        devServerOrigin: resolvedDevServerOrigin,
      });
    }

    return buildReactIframeAdapter({
      adapterId,
      builtinKey,
      displayName,
      bundleJsUrl: url,
      yaml,
      baseExternals,
      assetsMap,
      assetsScope,
      fallbackProps,
      frameExtras,
      frameTokensCss,
      declaredModes,
      ownPeers: resolvedBundlePeers,
      preambles: resolvedPreambles,
      devServerOrigin: resolvedDevServerOrigin,
    });
  }

  const { npm, subpath, version, deps: sourceDeps, external: sourceExternal } = yaml.source;

  const libraryUrl = buildEsmShUrl(npm, version, {
    subpath,
    external: [...baseExternals, ...sourceExternal],
    deps: sourceDeps,
  });

  if (framework === 'vue') {
    return buildVueIframeAdapter({
      adapterId,
      builtinKey,
      displayName,
      bundleJsUrl: libraryUrl,
      scopeNames: yaml.scope,
      scopeNamespace: yaml.scopeNamespace,
      docs: yaml.docs,
      components: yaml.components as ComponentDefinition[],
      typography,
      tokens: tokensFromYaml(yaml.tokens),
      themeModes: declaredModes,
      fallbackProps,
      frameExtras,
      frameTokensCss,
      vueVersion: yaml.vueVersion,
      peers: yaml.peers,
    });
  }

  return buildReactIframeAdapter({
    adapterId,
    builtinKey,
    displayName,
    bundleJsUrl: libraryUrl,
    yaml,
    baseExternals,
    assetsMap,
    assetsScope,
    fallbackProps,
    frameExtras,
    frameTokensCss,
    declaredModes,
  });
}
