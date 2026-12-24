import { z } from 'zod';
import YAML from 'yaml';
import { HOST_PEERS, isLockedPeerSpecifier } from './hostPeers';

// Exact semver required for every version pin (source + additionalModules).
// Ranges like "^1.2.3" let esm.sh pick whatever the latest matching publish
// is at render time, so a package compromised on npm gets pulled in
// automatically with no code change on our side. Exact pins turn that into a
// manual bump. Declared at the top of
// the module so every schema below can reference it without hitting the
// temporal dead zone during module evaluation.
const EXACT_SEMVER = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const EXACT_SEMVER_MESSAGE =
  'version must be an exact semver like "1.2.3" — ranges ("^1.0.0", "~1.2.0", "*") are rejected so a compromised npm publish cannot silently propagate to every viewer';

// Token categories the PropertiesPanel knows how to surface as quick-pick
// dropdowns. Used by `type: token` props to target a specific list from the
// design system's `tokens.<category>`. The three appearance-specific kinds
// (`color`, `spacing`, `radii`) are kept as-is since the CSS property rows
// already reference them by those names.
const TokenKindZ = z.enum([
  'color',
  'spacing',
  'radii',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'letterSpacing',
  'shadow',
  'borderWidth',
  'breakpoint',
  'zIndex',
  'opacity',
  'duration',
  'easing',
]);

const PropSchemaZ = z.object({
  name: z.string().min(1),
  // `color` renders a native color picker plus the design system's color
  // token dropdown. `token` pairs with `tokenKind` and renders a free-text
  // input with a typed dropdown (spacing / fontSize / shadow / …). `icon`
  // pairs with `iconSource` and renders a grid of live icon components
  // sourced from an additionalModule's namespace. The existing low-level
  // types stay for cases that don't want a specialized picker.
  type: z.enum([
    'string',
    'number',
    'boolean',
    'expression',
    'color',
    'token',
    'icon',
  ]),
  label: z.string().min(1),
  /** Required when `type: token`; ignored otherwise. */
  tokenKind: TokenKindZ.optional(),
  /**
   * When true, the properties panel wraps this prop's editor in a breakpoint
   * tab strip. Each tab edits the value for one breakpoint (from
   * `tokens.breakpoints`). A single value serialises as a scalar (`p="4"`);
   * multiple tabs serialise as an object literal (`p={{ initial: "4", md: "8" }}`).
   * The first breakpoint in `tokens.breakpoints` is treated as the implicit
   * base — its value alone collapses back to scalar form.
   */
  responsive: z.boolean().optional(),
  /**
   * For `type: icon` — scope key where icon components live. Usually matches
   * an additionalModule's `scopeNamespace` (e.g. "Icons" for
   * @radix-ui/react-icons). When set, the picker writes
   * `<Icons.HeartIcon />`; when omitted, icons are looked up in the
   * top-level scope and the picker writes `<HeartIcon />`.
   */
  iconSource: z.string().optional(),
  /**
   * For `type: icon` — only show icons with these names. Omit to list every
   * capitalised-name export in `iconSource`. Use to narrow a large icon
   * pack down to a curated set for a specific prop.
   */
  iconNames: z.array(z.string().min(1)).optional(),
  options: z
    .array(
      z.object({
        label: z.string(),
        value: z.union([z.string(), z.number(), z.boolean()]),
      }),
    )
    .optional(),
  iconOptions: z
    .array(z.object({ value: z.string(), iconKey: z.string(), title: z.string() }))
    .optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  group: z.enum(['layout', 'typography', 'appearance', 'content', 'state']).optional(),
});

// How a component maps onto a concrete HTML element + class set. Only
// consulted when the enclosing design system declares `source: { css: true }`.
// The resolver walks `components[]`, and for each entry with a `cssMapping`
// it synthesises a small React wrapper that renders `cssMapping.tag`, merges
// class contributions from variants and user-supplied className, and spreads
// every remaining prop as an HTML attribute. Components without a mapping in
// a css-source design fall through to native-HTML behaviour (react-live
// handles lowercase tag names natively).
//
// `variants` maps a prop name to either a string (boolean-style variant:
// truthy prop adds the class) or a value→class map (enum-style variant:
// prop value indexes into the class map). Prop names referenced by
// `variants` should appear in `props` so the Properties panel can surface
// the right editor.
const CssMappingZ = z.object({
  tag: z.string().min(1),
  defaultClass: z.string().optional(),
  variants: z
    .record(
      z.string().min(1),
      z.union([z.string(), z.record(z.string().min(1), z.string())]),
    )
    .optional(),
  slots: z
    .array(
      z.object({
        name: z.string().min(1),
        tag: z.string().min(1),
        className: z.string().optional(),
      }),
    )
    .default([]),
});

const ComponentZ = z.object({
  label: z.string().min(1),
  tagName: z.string().min(1),
  category: z.string().min(1),
  snippet: z.string().min(1),
  // Optional authoring metadata. Surfaces in the insertion menu and the
  // properties-panel header so the component has context at the point of use.
  description: z.string().optional(),
  // Longer Markdown usage prose handed to the design agents (chat, journey
  // worker, on-disk CLI reference): when to reach for this component rather
  // than another, gotchas, and do's/don'ts. Unlike `description` (a terse
  // one-liner for menus), this is not clipped, so keep it bounded or it bloats
  // the always-injected prompt.
  usage: z.string().optional(),
  docsUrl: z.string().url().optional(),
  /** Tag names that must be present higher in the tree or somewhere in the
   *  project for this component to work (e.g. `['TooltipProvider']`). Not
   *  enforced today; surfaces as a hint so authors can avoid footguns. */
  requires: z.array(z.string().min(1)).optional(),
  props: z.array(PropSchemaZ).default([]),
  /** CSS-first rendering spec; only consulted when `source.kind === 'css'`. */
  cssMapping: CssMappingZ.optional(),
});

// One declared text style for the `typography:` block. `snippet` is the JSX
// the Text tool drops and the inspector applies: a single root element with
// "Text" as its content (e.g. `<Heading size="7">Text</Heading>`). The editor
// validates the snippet shape at use; the schema only requires it be present.
const TypographyStyleZ = z.object({
  label: z.string().min(1),
  snippet: z.string().min(1),
  description: z.string().optional(),
});

const TokenMapZ = z.record(z.string(), z.string());

// Every token category is a flat `Record<string, string>`. Values flow two
// directions:
//   1. PropertiesPanel — typed pickers dispatch on `tokenKind` to surface the
//      right category as a quick-pick dropdown on the matching CSS property.
//   2. Iframe — the resolver emits every category as CSS custom properties
//      (`--color-*`, `--space-*`, `--font-size-*`, …) so JSX snippets can
//      reach them via `var(--…)`.
// `colorsDark` is a parallel override: same names as `colors`, emitted under
// `[data-theme="dark"]` for runtime theme-toggle support (wired fully in a
// later phase).
const TokensZ = z
  .object({
    colors: TokenMapZ.optional(),
    colorsDark: TokenMapZ.optional(),
    spacing: TokenMapZ.optional(),
    radii: TokenMapZ.optional(),
    fontFamilies: TokenMapZ.optional(),
    fontSizes: TokenMapZ.optional(),
    fontWeights: TokenMapZ.optional(),
    lineHeights: TokenMapZ.optional(),
    letterSpacing: TokenMapZ.optional(),
    shadows: TokenMapZ.optional(),
    borderWidths: TokenMapZ.optional(),
    breakpoints: TokenMapZ.optional(),
    zIndex: TokenMapZ.optional(),
    opacity: TokenMapZ.optional(),
    durations: TokenMapZ.optional(),
    easings: TokenMapZ.optional(),
  })
  .default({});

// Provider prop values can reference module exports and factory calls so
// things like `createTheme({...})` and `theme.darkAlgorithm` can be expressed
// in pure YAML:
//
//   props:
//     theme:
//       $factory: createTheme   # calls mod.createTheme(...$args)
//       $args:
//         - palette: { mode: dark }
//     algorithm:
//       $ref: theme.darkAlgorithm  # resolves to mod.theme.darkAlgorithm
//
// The resolver recursively walks every prop value replacing $ref/$factory
// objects with actual module exports. Non-marker objects and arrays pass
// through verbatim, so regular JSON/YAML structures work unchanged.
//
// `providers` is a nested chain: providers[0] is outermost, each subsequent
// entry wraps the next one's output, and providers[N-1] wraps `children`.
// This fits libraries that need multiple root-level providers (Chakra v3:
// ChakraProvider > ColorModeProvider > ToastProvider). Each provider can
// also declare `siblings`, rendered ahead of its wrapped content. Those cover
// side-effect components that must live inside a provider but do not compose
// as a wrapper (MUI's `<CssBaseline />`, Chakra's `<ColorModeScript />`).
const SiblingZ = z.object({
  import: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
});

const ProviderZ = z.object({
  import: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
  siblings: z.array(SiblingZ).default([]),
});

// `tailwind.render` — runtime config consumed by the iframe's Tailwind Play CDN.
// `config` is an object (theme/plugins) inlined into `window.tailwind.config`.
const TailwindRenderZ = z
  .object({
    enabled: z.boolean().default(false),
    config: z.record(z.string(), z.unknown()).default({}),
    customCss: z.string().default(''),
  })
  .default({ enabled: false, config: {}, customCss: '' });

// `tailwind.build` — build-time spec consumed by `statecraft design-system publish` /
// the live-source daemon. `config` is a string path into the user's repo.
// The editor does not act on these fields; defined here only so row YAML
// validation tolerates a `tailwind.build` block being present (lossless
// copy-paste between the CI manifest and the editor's YAML view).
const TailwindBuildZ = z
  .object({
    mode: z.enum(['v3', 'v4', 'none']).optional(),
    globalsCss: z.array(z.string()).default([]),
    config: z.string().optional(),
    content: z.array(z.string()).default([]),
  })
  .partial();

const TailwindZ = z
  .object({
    build: TailwindBuildZ.optional(),
    render: TailwindRenderZ.optional(),
  })
  .default({});

// Optional CSS-in-JS engine hint. Used downstream by `engineHint` /
// `styleCacheKind` consumers in the resolver to mount a matching cache
// wrapper around the rendered tree so DS styles flow into the iframe's
// `<head>` cleanly. Externalising the engine's packages is now unconditional
// (see `computeBaseExternals` / `HOST_PEERS`): every CSS-in-JS peer in the
// manifest is externalised so the library's bare imports resolve via the
// iframe importmap to one shared instance, matching the daemon's
// `REACT_IDENTITY_EXTERNALS`. `kind` is the only field.
const StyleCacheZ = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('emotion') }),
    z.object({ kind: z.literal('antd-cssinjs') }),
    z.object({ kind: z.literal('griffel') }),
    z.object({ kind: z.literal('styled-components') }),
    z.object({ kind: z.literal('styletron') }),
  ])
  .default({ kind: 'none' });

// Shared-peer specifiers that have to remain singletons between the host app
// and every preview iframe. React and its scheduler carry the host → iframe
// portal bridge that powers element selection, hover, and inline-edit; a
// design system that brought its own React instance would evaluate in a
// parallel React tree the host cannot see into. These cannot be overridden
// via `peers:`.
//
// Routing libraries are locked for a related reason: the canvas mounts a
// no-op `<MemoryRouter>` / `<Router>` per supported library above the DS
// JSX, so DS components that consume `<Link>` etc. find a provider. The
// provider only shares context with the DS bundle if both sides resolve
// the routing package to the same module instance, which the host importmap
// pin guarantees. A DS bringing its own routing version breaks that contract
// and returns us to `useContext is null`.
//
// Derived from `HOST_PEERS` so the manifest is the single source of truth
// (issue #74). Add a new locked specifier by flipping `locked: true` on
// the relevant `PeerEntry`.
export const LOCKED_PEER_SPECIFIERS: readonly string[] = HOST_PEERS.react
  .filter((entry) => entry.locked)
  .map((entry) => entry.specifier);

// Optional per-design-system importmap entries. Merged with the host app's
// default importmap at frame-mount time so a design system can bring its own
// version of a shared peer (styled-components v6, @tanstack/react-query, an
// unusual @emotion/react pin) without forcing the whole editor to bump. As of
// issue #276 that merge really does override a non-locked host pin, in both
// frame builders, via `buildFrameImportmapEntries`.
//
// The guard is `isLockedPeerSpecifier`, not `LOCKED_PEER_SPECIFIERS.includes`.
// It covers both frameworks (one schema serves React and Vue, and at
// validation time the framework is not always settled) and it matches the
// trailing-slash subpath prefixes, so `react/jsx-runtime` — carried as its own
// unlocked `PeerEntry` for the externals list — cannot be repointed to a second
// React. `LOCKED_PEER_SPECIFIERS` remains the React-only list the docs and
// `check-peer-parity.ts` quote.
const PeerZ = z.object({
  specifier: z
    .string()
    .min(1)
    .refine((s) => !isLockedPeerSpecifier(s), {
      message:
        '`specifier` cannot override a locked host peer (React, Vue and their runtime aliases, plus the routing primitives) — these must stay singletons with the host, or the frame gets two React/Vue copies and the portal/ref bridge stops working',
    }),
  // Peer URLs are constrained to esm.sh, because the rest of the resolver
  // pipeline already assumes esm.sh-resolved peer bundles (externals contract,
  // CORS, versioning). The CSP also only allow-lists esm.sh in `script-src`,
  // so anything else would 404 at render time anyway.
  url: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://esm.sh/'), {
      message:
        '`peers[].url` must be on `https://esm.sh/` — peer bundles share the editor\'s import pipeline and CSP allow-list.',
    }),
});

// Fonts loaded into each preview iframe. Two URL shapes are supported:
//   1. A stylesheet URL (Google Fonts, Fontshare, etc.) — rendered as
//      `<link rel="stylesheet">` so its `@font-face` rules apply.
//   2. A direct font file URL (.woff2/.woff/.ttf/.otf) — wrapped in an
//      `@font-face` rule using the declared family/weight/style/display.
// The `family` field doubles as a friendly label for the Properties panel.
const FontZ = z.object({
  family: z.string().min(1),
  url: z.string().url(),
  weight: z.string().optional(),
  style: z.string().optional(),
  display: z.string().optional(),
});

// `npm` may be a bare package ("@radix-ui/themes", "lucide-react") or a
// subpath import ("@mui/material/styles", "@emotion/react/css"). The resolver
// needs the base package name for esm.sh URL building + version pinning, and
// the subpath (if any) so it can fetch the right entry point.
function splitPackageSubpath(npm: string): { pkg: string; subpath?: string } {
  if (npm.startsWith('@')) {
    const firstSlash = npm.indexOf('/');
    if (firstSlash === -1) return { pkg: npm };
    const secondSlash = npm.indexOf('/', firstSlash + 1);
    if (secondSlash === -1) return { pkg: npm };
    return { pkg: npm.slice(0, secondSlash), subpath: npm.slice(secondSlash) };
  }
  const slash = npm.indexOf('/');
  if (slash === -1) return { pkg: npm };
  return { pkg: npm.slice(0, slash), subpath: npm.slice(slash) };
}

// Peer deps pinned on esm.sh via the `deps=` query param. Unblocks libraries
// that expect a specific version of a peer (e.g. Mantine → `@mantine/hooks`,
// Chakra v3 → `@emotion/is-prop-valid`) and would otherwise 404.
const DepsZ = z.record(z.string().min(1), z.string().min(1));

// Extra externals added to esm.sh's `external=` param on top of react/react-dom
// and style-cache externals. Lets libraries that share a runtime (e.g. an icon
// pack that imports from its parent component library) resolve through the
// host importmap instead of bundling a second copy.
const ExternalsZ = z.array(z.string().min(1));

export const SourceZ = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('none'),
  }),
  z.object({
    // `css` sources load no JS module. Components listed in `components[]`
    // with a `cssMapping` get synthesised by the resolver into trivial React
    // wrappers that apply classes from the mapping. Styling comes from the
    // top-level `stylesheets` / `globalCss` / `tailwind` paths, same as any
    // other source kind. Intended for classic CSS frameworks (BEM, Bulma,
    // Bootstrap) and designers onboarding a stylesheet without a React
    // component library behind it.
    kind: z.literal('css'),
  }),
  z.object({
    kind: z.literal('npm'),
    npm: z.string().min(1),
    subpath: z.string().optional(),
    version: z.string().min(1),
    deps: DepsZ.default({}),
    external: ExternalsZ.default([]),
  }),
  z.object({
    // `host` sources come from modules bundled with the Statecraft host app
    // itself. Used for the built-in shadcn/ui reference bundle and for the
    // rare escape-hatch libraries that cannot be packaged as a standalone
    // bundle. See `src/adapters/hostModules.tsx` for the registry.
    kind: z.literal('host'),
    host: z.string().min(1),
  }),
  z.object({
    // `live` sources are continuously rebuilt by the daemon from the user's
    // working tree and uploaded to Backend storage. The bundle pointer
    // (`bundleStorageId`/`bundleCssStorageId`) lives on the Backend
    // `designSystems` row and is updated by the daemon on every successful
    // build, so the YAML body itself stays stable across re-publishes.
    // Collaborators fetch from Backend storage, never from the engineer's
    // machine.
    //
    // A note on spelling. `kind: 'live'` is the normalised form: what
    // `SourceInputZ.transform` produces and what the rest of the code
    // reads. A manifest may not be written that way. The author writes the
    // flag `live: true`, and `SourceInputZ` has no `kind` key at all, so
    // `source: { kind: live }` fails with "source must specify `none: true`,
    // `css: true`, `npm`, `host`, or `live: true`". That trips people up
    // because every doc, comment and error message in this codebase calls
    // these "`kind: live` design systems", so the Rust loader now rejects the
    // wrong spelling at `--dry-run` (`source_block_is_valid` in
    // `live_source/manifest.rs`) rather than letting it reach a publish.
    kind: z.literal('live'),
  }),
]);

const SourceInputZ = z
  .object({
    none: z.boolean().optional(),
    css: z.boolean().optional(),
    npm: z.string().optional(),
    version: z.string().optional(),
    host: z.string().optional(),
    live: z.boolean().optional(),
    deps: DepsZ.optional(),
    external: ExternalsZ.optional(),
  })
  .superRefine((val, ctx) => {
    const modes = [
      val.none === true,
      val.css === true,
      val.npm !== undefined,
      val.host !== undefined,
      val.live === true,
    ].filter(Boolean).length;
    if (modes === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'source must specify `none: true`, `css: true`, `npm`, `host`, or `live: true`',
      });
    }
    if (modes > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'source must specify exactly one of `none`, `css`, `npm`, `host`, or `live`',
      });
    }
    if (val.npm !== undefined && !val.version) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: '`version` is required when `npm` is set',
      });
    }
    if (val.npm !== undefined && val.version && !EXACT_SEMVER.test(val.version)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: EXACT_SEMVER_MESSAGE,
      });
    }
  })
  .transform((val): z.infer<typeof SourceZ> => {
    if (val.none) return { kind: 'none' };
    if (val.css) return { kind: 'css' };
    if (val.live) return { kind: 'live' };
    if (val.host) return { kind: 'host', host: val.host };
    const { pkg, subpath } = splitPackageSubpath(val.npm as string);
    return {
      kind: 'npm',
      npm: pkg,
      subpath,
      version: val.version as string,
      deps: val.deps ?? {},
      external: val.external ?? [],
    };
  });

// Secondary modules fetched alongside the primary source. Typical use: icon
// packs (`@radix-ui/react-icons`, `lucide-react`, `@mui/icons-material`),
// subpath entry points (`@mui/material/styles`), or any library whose exports
// need to live in the same JSX scope. Each module carries its own version +
// scope + namespace alias so collisions are local to this spec, not global.
export const AdditionalModuleZ = z.object({
  npm: z.string().min(1),
  subpath: z.string().optional(),
  version: z.string().min(1),
  deps: DepsZ.default({}),
  external: ExternalsZ.default([]),
  scope: z.array(z.string().min(1)).default([]),
  scopeNamespace: z.string().min(1).optional(),
});

const AdditionalModuleInputZ = z
  .object({
    npm: z.string().min(1),
    version: z.string().regex(EXACT_SEMVER, EXACT_SEMVER_MESSAGE),
    deps: DepsZ.optional(),
    external: ExternalsZ.optional(),
    scope: z.array(z.string().min(1)).optional(),
    scopeNamespace: z.string().min(1).optional(),
  })
  .transform((val): z.infer<typeof AdditionalModuleZ> => {
    const { pkg, subpath } = splitPackageSubpath(val.npm);
    return {
      npm: pkg,
      subpath,
      version: val.version,
      deps: val.deps ?? {},
      external: val.external ?? [],
      scope: val.scope ?? [],
      scopeNamespace: val.scopeNamespace,
    };
  });

// Theme modes this design system supports. Declaring both enables the host's
// light/dark toggle: the resolver pre-evaluates every `$mode` marker once per
// mode, and the ThemeWrapper picks the right resolved tree at render time
// based on DesignSystemContext's current mode. Single-mode designs can omit
// this entirely and keep their static provider props.
const ThemeModeZ = z.enum(['light', 'dark']);

// Typed shortcut for the shadcn CSS-variable contract (~22 vars in HSL
// triplet form: `"30 14% 98%"`, used as `hsl(var(--background))`). Light vars
// emit under `:root`; dark vars emit under `[data-theme="dark"]`, matching
// the same selectors `tokens.colorsDark` already uses. Values are passed
// through verbatim so radius (`0.75rem`) and other non-HSL escapes work.
// Strictly additive to `globalCss`, which stays available as an escape hatch.
const ShadcnThemeZ = z
  .object({
    light: z.record(z.string().min(1), z.string()).default({}),
    dark: z.record(z.string().min(1), z.string()).default({}),
  })
  .default({ light: {}, dark: {} });

// Assets are passthrough URLs exposed in the JSX scope as `assets.<name>`.
// Snippets reference them as `<img src={assets.logo} />` without needing to
// hard-code remote URLs. Names must be valid JS identifiers so the dotted
// lookup compiles.
const AssetZ = z.object({
  name: z.string().regex(/^[A-Za-z_$][\w$]*$/,
    'asset name must be a valid JS identifier'),
  url: z.string().url(),
});

// Settings for a code handoff. `assetsFolder` is the repository folder that
// images on the canvas are copied into when a handoff writes code, for example
// `public/images`. Without it, the handoff step asks for one.
const HandoffZ = z
  .object({
    assetsFolder: z.string().min(1).optional(),
  })
  .optional();

// Build configuration for repo-authored manifests, consumed by the desktop
// daemon and by `statecraft design-system publish`. Identifies what the bundle is: entry,
// framework, optional frame wrapper. As of issue #49 the "how to build"
// half (install config, aliases, resolveConditions, scssShared, defines)
// also lives in the manifest, as top-level siblings of `build:`, making
// `statecraft.yaml` the single source of truth for the build. All of these
// are CI-only: the publish/import paths strip them before the row YAML is
// stored, and the web editor ignores them at runtime (declared optional
// below only so a full manifest validates cleanly if ever parsed pre-strip).
const BuildZ = z
  .object({
    entry: z
      .string()
      .min(1)
      .describe(
        'Bundle entry path, relative to the manifest file. The CI publisher resolves this against the directory containing statecraft.yaml.',
      ),
    entrySource: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Inline entry module source — the component barrel, written into the build scratch. For a repo with no barrel of its own, this keeps it in the manifest rather than generating a file into the working tree. Mutually exclusive with `entry`. The bundle barrel STAR-re-exports it, so write NAMED exports (`export { default as Button } from …`) and no default — a default here is ignored. And a name that two `export *` lines both carry is DROPPED rather than merged, per the ESM spec: `export * from \'naive-ui\'` beside `export * from \'./src/components/Modal\'` silently loses the `useModal` you wanted. Re-export a colliding name explicitly.',
      ),
    framework: z
      .union([z.literal('react'), z.literal('vue')])
      .describe(
        'Authoring framework. Must match the design system row in the workspace.',
      ),
    frame: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional provider wrapper. Same semantics as `import --frame` / `publish --frame` — the bundle re-exports this as `frameComponent` so the canvas wraps every render in it.',
      ),
    frameSource: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Inline frame wrapper source — an alternative to `frame` (a path) for when no single wrapper module exists to point at. The bundler writes it into scratch and re-exports its default as `frameComponent`. Mutually exclusive with `frame`; relative imports resolve against the repo root.',
      ),
    frameLanguage: z
      .union([z.literal('tsx'), z.literal('jsx'), z.literal('vue')])
      .optional()
      .describe(
        'Language of `frameSource`, picking the synthesised file extension. Defaults from `framework` when omitted.',
      ),
    frameInstall: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional Vue app-install hook. Repo-relative path to a module whose default export is `(app) => void`, re-exported by the bundle as `installFrame` and called on the frame app before mount. This is how libraries that install as a plugin rather than a wrapper component — Vuetify (`createVuetify()`), PrimeVue, vue-i18n — reach the canvas. `frame` wraps the template; `frameInstall` gets the app instance.',
      ),
    frameInstallSource: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Inline app-install hook source — an alternative to `frameInstall` (a path) for when no single module exists to point at. It must DEFAULT-export the hook (`export default (app) => { app.use(…) }`): the bundle barrel reads it as `export { default as installFrame } from …`, so a named `export function installFrame` is not read and the build fails with "1 name imported but not exported: default". Mutually exclusive with `frameInstall`; relative imports resolve against the repo root.',
      ),
    plugins: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Repo-relative path to a module whose default export is an array of Vite plugins, spread into the generated config after the framework plugin. For a build-time transform the repo applies and ours does not.',
      ),
    pluginsSource: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The same array inline. Mutually exclusive with `plugins`. Written to the build scratch with its repo-relative imports rewritten.',
      ),
    extraPackages: z
      .record(z.string().min(1), z.string().min(1))
      .optional()
      .describe(
        "npm packages installed into the BUILD SCRATCH as name → semver range. Three uses. (1) `pluginsSource` / `frameInstallSource` resolve their bare imports from the scratch, and under pnpm only a DIRECT dependency is resolvable — so a Nuxt app that gets `unplugin-vue-components` through `@nuxt/kit` cannot import it. (2) Pinning a version the repo's own config was written against (its exact `unocss`, say). (3) A package a REPO-OWNED file imports that the repo cannot resolve — Nuxt's generated `.nuxt/app.config.mjs` reaching for a transitive `defu`. That third one works because a listed package is offered to any importer as a FALLBACK: normal resolution runs first and always wins, so a package the repo can already resolve keeps its own copy and nothing is overridden. A name that is also an external (a peer like `vue`) is excluded — those resolve through the iframe importmap at render time. Adding it to the repo's package.json is not an option: the manifest exists so the working tree stays untouched.",
      ),
    bundler: z
      .enum(['legacy', 'builtin', 'vite', 'webpack', 'rspack', 'rsbuild', 'nextjs', 'rollup', 'tsup', 'tsdown', 'nuxt', 'astro'])
      .optional()
      .describe(
        "Which bundler builds the design system. `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` and `astro` build with the repo's own bundler and config. React frames use the repo's own React (18 or later), and Vue frames the repo's own Vue 3. `webpack`, `rspack`, `rollup`, `tsup` and `tsdown` need `bundlerConfig`. `legacy` (the default) uses Statecraft's built-in bundler. Statecraft does not work out the bundler: name it here.",
      ),
    bundlerConfig: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Bundler config file, relative to the manifest. Required with `bundler: webpack`, `rspack`, `rollup`, `tsup` and `tsdown`. With `bundler: vite` or `rsbuild`, leave it out to let the bundler find its own config file. `nextjs`, `nuxt` and `astro` always use the Next, Nuxt or Astro config in `bundlerRoot`, or the folder of statecraft.yaml.',
      ),
    bundlerConfigIndex: z
      .union([z.number().int().min(0), z.string().min(1)])
      .optional()
      .describe(
        'Which configuration to use when `bundlerConfig` exports more than one. For a list, give its number, counting from 0: Rollup configs often export one build for JavaScript and one for type declarations, so use the JavaScript one. For an object of configurations, give the key: electron-vite exports `main`, `preload` and `renderer`, so use `renderer`. A name also picks the configuration in a list with that `name`, such as `client` in Rsbuild.',
      ),
    bundlerArgs: z
      .array(z.string())
      .optional()
      .describe(
        "Extra command-line arguments for a bundler config that reads the command line, for example with `process.argv` or yargs. Statecraft runs the config as its own command, such as `webpack --mode production`, `vite build --mode production` or `rollup -c rollup.config.mjs`, and adds these after it. Example: `[--env, target=lib]`. They do not change the mode: `--mode` is always `production` for the published bundle.",
      ),
    classScanner: z
      .union([
        z.enum(['tailwind4', 'tailwind3', 'unocss', 'panda', 'none']),
        z.object({ tool: z.enum(['tailwind4', 'tailwind3', 'unocss', 'panda', 'none']), config: z.string().min(1).optional() }),
      ])
      .optional()
      .describe(
        "The CSS tool that finds class names in the repo's files, so classes typed in frames are styled straight away: `tailwind4`, `tailwind3`, `unocss`, `panda` or `none`. For Tailwind, Statecraft adds the frame folders to the stylesheets in `styles`, so list the stylesheet that loads the tool there. `tailwind3` needs the path to the Tailwind config, relative to the manifest: `{ tool: tailwind3, config: tailwind.config.js }`. For `unocss`, Statecraft passes frame code to the UnoCSS plugin in the repo's bundler config; list `uno.css` in `styles`. `panda` needs the path to the Panda config: `{ tool: panda, config: panda.config.ts }`; Statecraft runs the repo's Panda 2 or later on the frames. With tsup and tsdown only `tailwind4` is supported, and with Rollup only Tailwind. Leave it out and a class typed in a frame is styled only once a build has seen it.",
      ),
    bundlerRoot: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Folder the bundler runs from, relative to the manifest. Use it in a monorepo when the app's bundler config is in another package. Defaults to the manifest's folder.",
      ),
    styles: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Global stylesheets the bundle imports, with `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro`: files relative to the manifest, or package specifiers such as `@fontsource/inter`. An app usually imports these in its own entry file (for example `src/main.tsx`), which the bundle does not use. List every stylesheet that file imports, including the one with the Tailwind import.",
      ),
    pluginFilter: z
      .object({ exclude: z.array(z.string().min(1)).default([]) })
      .optional()
      .describe(
        "With `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro`, plugins in the repo's bundler config to leave out. Name a Vite, Rollup, tsdown or tsup (esbuild) plugin by its `name`, and a webpack, Rspack, Rsbuild or Next.js plugin by its class name, such as `HtmlWebpackPlugin`. Use it for a plugin that only applies to a whole app, such as a PWA or error-upload plugin, when the build names it as the cause of a failure.",
      ),
    devServerMemoryMb: z
      .number()
      .int()
      .min(256)
      .optional()
      .describe(
        "With `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`, `rollup`, `tsup`, `tsdown`, `nuxt` or `astro`, the most memory in megabytes the dev server's Node process may use for JavaScript, for example 4096. Leave it out to use Node's default, which depends on the computer's memory.",
      ),
  })
  .describe(
    'CI-publish build configuration. Only consulted by `statecraft design-system publish`; the runtime resolver ignores it.',
  );

export const DesignSystemYamlZ = z.object({
  name: z.string().min(1).optional(),
  // System-level design documentation (Markdown), the DESIGN.md-equivalent
  // for this design system. Principles, layout/spacing conventions, and
  // especially a "Don'ts" section. Handed to every design agent (in-app chat,
  // journey-import worker, and the on-disk CLI reference) so generated UI
  // follows the system's rules as well as its component list. A shared key
  // (survives `strip_ci_only_blocks`), so `kind: live` systems author it in
  // `statecraft.yaml` and it reaches the row on every rebuild. Keep it
  // bounded: unbounded prose is token-heavy, and the renderers cap what they
  // inject.
  docs: z.string().optional(),
  source: SourceInputZ,
  // Identifiers exposed to state JSX. Hand-authored; the CI publisher never
  // rewrites this list. Keep it curated: leaving the bundle's hooks,
  // contexts, cva variant fns, and utility functions out of `scope` keeps
  // them out of the canvas palette, where they would render as broken
  // pseudo-components (`<useToast />`, `<buttonVariants />`).
  // `_design-systems/<slug>.exports.txt` lists the bundle's named exports
  // so authoring agents have a copy-from list. `statecraft design-system publish` warns
  // when bundle exports aren't represented here; `--strict-scope` fails on
  // mismatch.
  scope: z.array(z.string().min(1)).default([]),
  // Optional exact Vue version (e.g. "3.5.13") for Vue design systems. A
  // shared key (survives `strip_ci_only_blocks`): the build pins the scratch
  // `@vue/compiler-sfc` to it and the canvas swaps the iframe runtime's
  // `vue` esm.sh URL to match, so compiler and runtime agree (issue #177).
  // Absent → host `DEFAULT_VUE_VERSION`. Ignored for React.
  vueVersion: z.string().optional(),
  build: BuildZ.optional(),
  // CI-only build config (issue #49). The manifest carries these alongside
  // `build:` as the single source of truth for the daemon + CI publish. The
  // import/publish paths strip them before the row YAML is stored, so the
  // editor never acts on them; declared optional here only so a full
  // manifest validates cleanly if parsed before the strip pass.
  install: z
    .object({
      installCwd: z.string().optional(),
      installCommand: z.string().optional(),
      // `pnpm`, or `pnpm@12.3.4` to run that exact version (through Corepack
      // for pnpm and Yarn; Bun must already be at that version).
      packageManager: z
        .string()
        .regex(/^(npm|pnpm|yarn|bun)(@[0-9A-Za-z.+-]+)?$/)
        .optional(),
      skipInstall: z.boolean().optional(),
      runInstallScripts: z.boolean().optional(),
      workspaceBuildCommand: z.string().optional(),
      // The command a handoff runs to check the agent's change, for example
      // `pnpm run typecheck`. It runs in the folder that holds statecraft.yaml.
      // With none set, and none passed with the handoff, the change is not
      // checked. `workspaceBuildCommand` is never used as the check.
      verifyCommand: z.string().optional(),
      /**
       * Scope → registry URL (issue #278). `default` (or `*`) sets the base
       * registry; anything else is a scope, with a leading `@` optional.
       *
       * A company design system routinely routes its own scope at a private
       * registry through a committed `.npmrc`, and its packages are just as
       * routinely mirrored on public npm at matching versions — so a redirect
       * is the whole of what an import needs. Before this key the only way to
       * pass one was `installCommand`, which takes over the entire install
       * line and so suppresses `packageManager` and `skipInstall`: a repo
       * needing one override lost the whole install surface to get it.
       */
      registry: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  aliases: z
    .array(
      z.object({
        name: z.string(),
        path: z.string().optional(),
        source: z.string().optional(),
      }),
    )
    .optional(),
  resolveConditions: z.array(z.string()).optional(),
  // One path or several, prepended to every SCSS block in order. A list since
  // issue #249, because a single `@import` can only satisfy one shared module
  // and real setups inject functions + mixins + breakpoints. The scalar form
  // is still accepted so existing manifests keep validating.
  scssShared: z.union([z.string(), z.array(z.string())]).optional(),
  // Directories on Sass's load path, so a shared file's own bare
  // `@use 'abstracts/mixins'` resolves.
  scssLoadPaths: z.array(z.string()).optional(),
  // Environment variables set on every process the build starts: install,
  // workspace build, bundler and dev server. For build-time checks such as
  // a config that throws without `DATABASE_URL`. The file is committed, so
  // use placeholder values, not secrets.
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
  // The Node version to build with when the running Node does not satisfy
  // the repo. With `manager`, that manager runs the exact version, and only
  // when it already has it installed. Without `manager`, the build uses the
  // Node on PATH and checks that it is this version (`22`, `22.12` or
  // `22.12.0`). Statecraft never installs Node.
  node: z
    .object({
      manager: z.enum(['nvm', 'fnm', 'volta']).optional(),
      // YAML reads an unquoted `22.10` as the number 22.1, so a number is
      // refused rather than turned back into text.
      version: z.unknown().superRefine((v, ctx) => {
        if (typeof v === 'number') {
          ctx.addIssue({
            code: 'custom',
            message: `Put \`node.version\` in quotes, such as \`version: "22.12.0"\`. YAML reads an unquoted version as a number and can drop digits, so 22.10 becomes 22.1. This one was read as ${v}.`,
          });
        } else if (typeof v !== 'string' || !/^\d+(\.\d+){0,2}$/.test(v)) {
          ctx.addIssue({ code: 'custom', message: '`node.version` must be a version such as "22.12.0", "22.12" or "22".' });
        }
      }).transform((v) => v as string),
    })
    .superRefine((node, ctx) => {
      if (node.manager && !/^\d+\.\d+\.\d+$/.test(node.version)) {
        ctx.addIssue({
          code: 'custom',
          path: ['version'],
          message: 'With `node.manager` set, `node.version` must have all 3 parts, such as 22.12.0.',
        });
      }
    })
    .optional(),
  defines: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .optional(),
  cssEngine: z.string().optional(),
  pandaConfig: z.string().optional(),
  // Optional alias that binds the entire loaded module to a single name in
  // scope. Useful when JSX references the library through a namespace, e.g.
  // `<RadixUI.Callout.Root>` or `<MUI.Box>`. Without this, each nested path
  // would need to be listed in `scope` individually.
  scopeNamespace: z.string().min(1).optional(),
  // Secondary npm modules loaded alongside `source`. Their exports are merged
  // into the JSX scope; collisions surface as resolve errors.
  additionalModules: z.array(AdditionalModuleInputZ).default([]),
  /**
   * Additional importmap entries merged into each preview iframe's importmap
   * alongside the host app's default pins. Each entry maps a bare specifier
   * (e.g. "styled-components") to a concrete ESM URL the iframe should resolve
   * it to. Use this when the design system's bundle imports a peer that isn't
   * in the host's default importmap, or when it needs a different version
   * than the host pins. Specifiers in the locked list (react, react-dom,
   * react-dom/client, scheduler) are rejected, because those must stay
   * singletons with the host app.
   */
  peers: z.array(PeerZ).default([]),
  providers: z.array(ProviderZ).default([]),
  /**
   * Light/dark theme support. When this lists more than one mode, the host
   * renders a mode toggle and any `{ $mode: { light: X, dark: Y } }` markers
   * in provider props resolve reactively. Single-mode / absent = static
   * providers, no toggle.
   */
  themeModes: z.array(ThemeModeZ).default([]),
  styleCache: StyleCacheZ,
  // Stylesheet URLs may be absolute (`https://…`), root-relative
  // (`/builtin-bundles/shadcn.css`, resolved against the host origin at
  // adapter resolve time so they work inside srcdoc iframes), or the
  // `host:<name>` scheme (rewritten to a Vite-hashed URL by the host source
  // path). Validation is intentionally loose: bad URLs surface as iframe
  // network errors, which are easier to diagnose than a generic schema fail.
  stylesheets: z.array(z.string().min(1)).default([]),
  fonts: z.array(FontZ).default([]),
  /** Passthrough URLs exposed as `assets.<name>` in snippet scope. */
  assets: z.array(AssetZ).default([]),
  handoff: HandoffZ,
  globalCss: z.string().default(''),
  /** Typed shortcut for shadcn-style CSS variable themes. See ShadcnThemeZ. */
  shadcnTheme: ShadcnThemeZ,
  tailwind: TailwindZ,
  tokens: TokensZ,
  components: z.array(ComponentZ).default([]),
  // Prop schema used for components not listed in `components` — lets the
  // properties panel offer sensible defaults like `className` / `style`.
  fallbackProps: z.array(PropSchemaZ).default([]),
  // Declared text styles. Each entry powers the Text tool's style dropdown
  // (the `snippet` is dropped on the canvas) and the inspector's text-style
  // switcher (re-styles a selected text element, keeping its text). The snippet
  // is whatever the DS styles text with: a component (`<Heading size="9">`), a
  // prop preset (`<Text size="1" color="gray">`), or classname'd HTML
  // (`<p className="eyebrow">`). Empty → the editor falls back to plain-HTML
  // roles (h1–h6/p/span/…), so a DS only opts in by listing styles here.
  typography: z.array(TypographyStyleZ).default([]),
});

export type DesignSystemYaml = z.infer<typeof DesignSystemYamlZ>;

export type ParseError = { path: string; message: string };

export type ParseResult =
  | { ok: true; data: DesignSystemYaml }
  | { ok: false; errors: ParseError[] };

export function parseDesignSystemYaml(source: string): ParseResult {
  let raw: unknown;
  try {
    raw = YAML.parse(source);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [{ path: '', message: `YAML parse error: ${message}` }] };
  }
  if (raw === null || raw === undefined) {
    return { ok: false, errors: [{ path: '', message: 'Document is empty' }] };
  }
  const result = DesignSystemYamlZ.safeParse(raw);
  if (result.success) {
    return { ok: true, data: result.data };
  }
  return {
    ok: false,
    errors: result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}
