import { z } from 'zod';
import YAML from 'yaml';
import { HOST_PEERS, isLockedPeerSpecifier } from './hostPeers';

// Exact semver required for all version pins so esm.sh never resolves moving
// ranges at render time. Declared at module top for schemas below.
const EXACT_SEMVER = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const EXACT_SEMVER_MESSAGE =
  'version must be an exact semver like "1.2.3" — ranges ("^1.0.0", "~1.2.0", "*") are rejected so a compromised npm publish cannot silently propagate to every viewer';

// Token categories surfaced as quick-pick dropdowns by PropertiesPanel for `type: token` props.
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
  // `color`: color picker + color token dropdown.
  // `token`: free-text + typed dropdown (paired with `tokenKind`).
  // `icon`: live icon grid from an additionalModule namespace (paired with `iconSource`).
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
   * Wraps the prop editor in a breakpoint tab strip (from `tokens.breakpoints`).
   * A single base-breakpoint value serializes as a scalar; multiple tabs serialize
   * as an object literal (e.g. `p={{ initial: "4", md: "8" }}`).
   */
  responsive: z.boolean().optional(),
  /** For `type: icon`: scope key holding icon components (e.g. "Icons"). Omit for top-level scope. */
  iconSource: z.string().optional(),
  /** For `type: icon`: allowlist of icon names to show. Omit to list all capitalized exports. */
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

// Maps a component onto an HTML element + classes when `source: { css: true }`.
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
  description: z.string().optional(),
  // Markdown usage guide injected into design agent prompts; keep bounded.
  usage: z.string().optional(),
  docsUrl: z.string().url().optional(),
  /** Tag names required higher in the tree (e.g. `['TooltipProvider']`). Advisory hint only. */
  requires: z.array(z.string().min(1)).optional(),
  props: z.array(PropSchemaZ).default([]),
  /** CSS-first rendering spec; only consulted when `source.kind === 'css'`. */
  cssMapping: CssMappingZ.optional(),
});

// Declared text style for `typography:` (single root element with "Text" content).
const TypographyStyleZ = z.object({
  label: z.string().min(1),
  snippet: z.string().min(1),
  description: z.string().optional(),
});

const TokenMapZ = z.record(z.string(), z.string());

// Flat `Record<string, string>` token maps. Surfaced in PropertiesPanel pickers
// and emitted as CSS custom properties (`--color-*`, `--space-*`, etc.) in the iframe.
// `colorsDark` overrides `colors` under `[data-theme="dark"]`.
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

// Provider props support `$factory`/`$args` and `$ref` markers (recursively
// resolved against module exports; plain values pass through verbatim).
// `providers` nests outermost-first (`providers[0]` wraps `providers[1]` ...
// wraps `children`), and each may declare `siblings` rendered ahead of its
// wrapped content (e.g. `<CssBaseline />`, `<ColorModeScript />`).
const SiblingZ = z.object({
  import: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
});

const ProviderZ = z.object({
  import: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
  siblings: z.array(SiblingZ).default([]),
});

// Runtime config for the iframe's Tailwind Play CDN (`window.tailwind.config`).
const TailwindRenderZ = z
  .object({
    enabled: z.boolean().default(false),
    config: z.record(z.string(), z.unknown()).default({}),
    customCss: z.string().default(''),
  })
  .default({ enabled: false, config: {}, customCss: '' });

// Build-time Tailwind spec for `statecraft design-system publish` and the daemon.
// Ignored at runtime; accepted here so CI manifests validate without stripping.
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

// Optional CSS-in-JS engine hint so the resolver mounts the matching style cache
// wrapper in the iframe. Engine packages are externalized unconditionally via `HOST_PEERS`.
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

// Singleton peers shared between host and preview iframe that cannot be
// overridden via `peers:`: React/scheduler (host->iframe portal bridge for
// selection/hover/inline-edit) and routing libraries (shared context with the
// canvas's no-op router wrapper). Derived from `HOST_PEERS` (`locked: true`).
export const LOCKED_PEER_SPECIFIERS: readonly string[] = HOST_PEERS.react
  .filter((entry) => entry.locked)
  .map((entry) => entry.specifier);

// Per-DS importmap entries merged over non-locked host pins via
// `buildFrameImportmapEntries`. Guarded by `isLockedPeerSpecifier` (covering
// both React and Vue plus subpath prefixes like `react/jsx-runtime`) rather
// than `LOCKED_PEER_SPECIFIERS.includes`.
const PeerZ = z.object({
  specifier: z
    .string()
    .min(1)
    .refine((s) => !isLockedPeerSpecifier(s), {
      message:
        '`specifier` cannot override a locked host peer (React, Vue and their runtime aliases, plus the routing primitives) — these must stay singletons with the host, or the frame gets two React/Vue copies and the portal/ref bridge stops working',
    }),
  // Restricted to esm.sh to match the resolver pipeline and iframe CSP.
  url: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://esm.sh/'), {
      message:
        '`peers[].url` must be on `https://esm.sh/` — peer bundles share the editor\'s import pipeline and CSP allow-list.',
    }),
});

// Fonts loaded into preview iframes: stylesheet URLs (`<link rel="stylesheet">`)
// or direct font files (.woff2/.woff/.ttf/.otf, wrapped in `@font-face`).
const FontZ = z.object({
  family: z.string().min(1),
  url: z.string().url(),
  weight: z.string().optional(),
  style: z.string().optional(),
  display: z.string().optional(),
});

// Split a bare package ("@radix-ui/themes") or subpath ("@mui/material/styles").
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

// Peer deps pinned on esm.sh via `deps=`.
const DepsZ = z.record(z.string().min(1), z.string().min(1));

// Extra esm.sh `external=` specifiers resolved through the host importmap.
const ExternalsZ = z.array(z.string().min(1));

export const SourceZ = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('none'),
  }),
  z.object({
    // Loads no JS module; resolver wraps `cssMapping` components as plain HTML
    // elements styled by `stylesheets` / `globalCss` / `tailwind`.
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
    // Modules bundled with the host app (see `src/adapters/hostModules.tsx`).
    kind: z.literal('host'),
    host: z.string().min(1),
  }),
  z.object({
    // Rebuilt by the daemon and uploaded to Backend storage (`bundleStorageId`/
    // `bundleCssStorageId` on the `designSystems` row, keeping YAML stable).
    // Note: `kind: 'live'` is the normalized output of `SourceInputZ`; authors
    // write `live: true` in YAML (validated by `source_block_is_valid` in Rust).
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

// Secondary npm modules fetched alongside `source` (e.g. icon packs or subpath entry points).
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

// Supported theme modes; declaring both enables the host light/dark toggle and `$mode` resolution.
const ThemeModeZ = z.enum(['light', 'dark']);

// Shortcut for shadcn CSS variables (`light` under `:root`, `dark` under `[data-theme="dark"]`).
// Values pass through verbatim; additive to `globalCss`.
const ShadcnThemeZ = z
  .object({
    light: z.record(z.string().min(1), z.string()).default({}),
    dark: z.record(z.string().min(1), z.string()).default({}),
  })
  .default({ light: {}, dark: {} });

// Passthrough URLs exposed in JSX scope as `assets.<name>` (valid JS identifiers).
const AssetZ = z.object({
  name: z.string().regex(/^[A-Za-z_$][\w$]*$/,
    'asset name must be a valid JS identifier'),
  url: z.string().url(),
});

// Handoff settings; `assetsFolder` is the repo directory where canvas images are copied.
const HandoffZ = z
  .object({
    assetsFolder: z.string().min(1).optional(),
  })
  .optional();

// CI-only build config for repo-authored manifests, consumed by the desktop
// daemon and `statecraft design-system publish`. Stripped before row YAML is
// stored; declared optional here so full manifests validate pre-strip.
const BuildZ = z
  .object({
    entry: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Bundle entry path, relative to the manifest file. The CI publisher resolves this against the directory containing statecraft.yaml. Mutually exclusive with `entrySource`.',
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
  .superRefine((build, ctx) => {
    const hasEntry = Boolean(build.entry);
    const hasEntrySource = Boolean(build.entrySource);
    if (!hasEntry && !hasEntrySource) {
      ctx.addIssue({
        code: 'custom',
        path: ['entry'],
        message: 'Set either `build.entry` or `build.entrySource`.',
      });
    } else if (hasEntry && hasEntrySource) {
      ctx.addIssue({
        code: 'custom',
        path: ['entrySource'],
        message: '`build.entry` and `build.entrySource` are mutually exclusive.',
      });
    }
  })
  .describe(
    'CI-publish build configuration. Only consulted by `statecraft design-system publish`; the runtime resolver ignores it.',
  );

export const DesignSystemYamlZ = z.object({
  slug: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  repo: z
    .object({
      url: z.string().min(1).optional(),
      branch: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    })
    .optional(),
  // System-level Markdown design guidelines injected into design agent prompts.
  // Survives `strip_ci_only_blocks`; keep bounded.
  docs: z.string().optional(),
  source: SourceInputZ,
  // Curated identifiers exposed to state JSX (excludes hooks, contexts, and utilities
  // so they don't appear in the palette). Not rewritten by the CI publisher.
  scope: z.array(z.string().min(1)).default([]),
  // Optional exact Vue version (e.g. "3.5.13") for Vue design systems. Survives
  // `strip_ci_only_blocks`: pins `@vue/compiler-sfc` and the canvas iframe's
  // `vue` esm.sh URL so compiler and runtime agree. Absent -> `DEFAULT_VUE_VERSION`.
  vueVersion: z.string().optional(),
  build: BuildZ.optional(),
  // CI-only build config siblings of `build:`. Stripped before row YAML is
  // stored; declared optional here so full manifests validate pre-strip.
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
      // Command run in the manifest directory to verify handoff changes (e.g. `pnpm run typecheck`).
      // `workspaceBuildCommand` is never used as a fallback.
      verifyCommand: z.string().optional(),
      /**
       * Scope -> registry URL (`default` or `*` sets the base registry; leading `@`
       * optional on scopes). Lets repos with a private `.npmrc` redirect scopes to
       * public npm without replacing the whole install line via `installCommand`.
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
  // One path or a list prepended to every SCSS block in order (scalar form
  // kept for back-compat).
  scssShared: z.union([z.string(), z.array(z.string())]).optional(),
  // Directories on Sass's load path, so a shared file's own bare
  // `@use 'abstracts/mixins'` resolves.
  scssLoadPaths: z.array(z.string()).optional(),
  // Env vars set on build/install/dev-server processes (use placeholder values, not secrets).
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
  // Required Node version. With `manager`, runs an already-installed version;
  // without `manager`, checks the Node on PATH. Never installs Node.
  node: z
    .object({
      manager: z.enum(['nvm', 'fnm', 'volta']).optional(),
      // Reject unquoted YAML numbers (e.g. 22.10 parses as 22.1).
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
  // Optional namespace alias binding the entire loaded module (e.g. `<RadixUI.Callout.Root>`).
  scopeNamespace: z.string().min(1).optional(),
  // Secondary npm modules merged into JSX scope; collisions surface as resolve errors.
  additionalModules: z.array(AdditionalModuleInputZ).default([]),
  /**
   * Extra importmap entries merged into preview iframes alongside host defaults.
   * Locked host peers (React, Vue, routing) are rejected.
   */
  peers: z.array(PeerZ).default([]),
  providers: z.array(ProviderZ).default([]),
  /** Declaring both modes enables the theme toggle and reactive `$mode` provider props. */
  themeModes: z.array(ThemeModeZ).default([]),
  styleCache: StyleCacheZ,
  // Absolute URLs, root-relative paths (resolved against host origin for srcdoc),
  // or `host:<name>` specifiers.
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
  // Fallback prop schema for components not listed in `components`.
  fallbackProps: z.array(PropSchemaZ).default([]),
  // Declared text styles for the Text tool and inspector switcher. Falls back to
  // plain-HTML roles (h1-h6/p/span/...) when empty.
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
