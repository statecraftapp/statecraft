// Design-system YAML validator, Phase 2.5.
//
// A duplicate of the parsing path in src/adapters/yamlSchema.ts. The worker's
// tsconfig restricts `include` to its own src/, so reaching across the repo for
// the original would mean widening the import surface. The risk of duplication
// is acceptable: divergence between the two validators means the worker either
// over- or under-rejects, but the editor's validator runs again on the
// resulting designSystems row, so any silent gap surfaces when the user
// inspects the published row.
//
// Sync rule: keep this file in lock-step with src/adapters/yamlSchema.ts, which
// is now schema-only. The starter-template emitters it used to carry were
// deleted when the editor stopped offering a hand-authoring form, leaving
// `daemon/core/src/design_system_templates.rs` (behind `statecraft
// design-system create`) as the sole set. Templates are an authoring concern
// rather than a validation one, so nothing here mirrors them.

import { z } from 'zod';
import YAML from 'yaml';

const EXACT_SEMVER = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const EXACT_SEMVER_MESSAGE =
  'version must be an exact semver like "1.2.3" — ranges ("^1.0.0", "~1.2.0", "*") are rejected so a compromised npm publish cannot silently propagate to every viewer';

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
  tokenKind: TokenKindZ.optional(),
  responsive: z.boolean().optional(),
  iconSource: z.string().optional(),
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
  // Longer Markdown usage prose; mirror of `src/adapters/yamlSchema.ts`.
  usage: z.string().optional(),
  docsUrl: z.string().url().optional(),
  requires: z.array(z.string().min(1)).optional(),
  props: z.array(PropSchemaZ).default([]),
  cssMapping: CssMappingZ.optional(),
});

const TokenMapZ = z.record(z.string(), z.string());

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

const SiblingZ = z.object({
  import: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
});

const ProviderZ = z.object({
  import: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
  siblings: z.array(SiblingZ).default([]),
});

const TailwindZ = z
  .object({
    enabled: z.boolean().default(false),
    config: z.record(z.string(), z.unknown()).default({}),
    customCss: z.string().default(''),
  })
  .default({ enabled: false, config: {}, customCss: '' });

const StyleCacheZ = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({
      kind: z.literal('emotion'),
      key: z.string().optional(),
      version: z.string().regex(EXACT_SEMVER, EXACT_SEMVER_MESSAGE).default('11.14.0'),
    }),
    z.object({ kind: z.literal('antd-cssinjs') }),
    z.object({ kind: z.literal('griffel') }),
    z.object({ kind: z.literal('styled-components') }),
    z.object({ kind: z.literal('styletron') }),
  ])
  .default({ kind: 'none' });

// Mirror of `HOST_PEERS[*].locked` in `src/adapters/hostPeers.ts`, which this
// package cannot import. It had drifted to four entries — no routers, no Vue,
// exact-match only — so the agent could propose a peer this validator accepted
// and `load_manifest` then refused, spending a build to learn it. Prefixes are
// matched as prefixes for the reason `hostPeers.ts` gives: `react/jsx-runtime`
// is unlocked in its own right and must not become a second React through the
// `react/` key.
const LOCKED_PEER_SPECIFIERS = [
  'react',
  'react-dom',
  'react-dom/client',
  'scheduler',
  'react-router-dom',
  'wouter',
  'wouter/memory-location',
  '@tanstack/react-router',
  'next/link',
  'next/navigation',
  'next/router',
  'vue',
  // Locked since issue #280 — it moves in lockstep with `vueVersion`.
  '@vue/shared',
  '@vue/runtime-core',
  '@vue/runtime-dom',
] as const;

const LOCKED_PEER_PREFIXES = ['react/', 'react-dom/'] as const;

function isLockedPeerSpecifier(s: string): boolean {
  if (LOCKED_PEER_SPECIFIERS.includes(s as (typeof LOCKED_PEER_SPECIFIERS)[number])) {
    return true;
  }
  return LOCKED_PEER_PREFIXES.some((p) => s.startsWith(p));
}

const PeerZ = z.object({
  specifier: z
    .string()
    .min(1)
    .refine((s) => !isLockedPeerSpecifier(s), {
      message:
        '`specifier` cannot override a locked host peer (React, Vue and their runtime aliases, plus the routing primitives)',
    }),
  url: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://esm.sh/'), {
      message: '`peers[].url` must be on `https://esm.sh/`',
    }),
});

const FontZ = z.object({
  family: z.string().min(1),
  url: z.string().url(),
  weight: z.string().optional(),
  style: z.string().optional(),
  display: z.string().optional(),
});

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

const DepsZ = z.record(z.string().min(1), z.string().min(1));
const ExternalsZ = z.array(z.string().min(1));

// Canonical output-shape contract for the source transform below; the runtime
// schema object is intentionally consumed only via `z.infer<typeof SourceZ>`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const SourceZ = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('css') }),
  z.object({
    kind: z.literal('npm'),
    npm: z.string().min(1),
    subpath: z.string().optional(),
    version: z.string().min(1),
    deps: DepsZ.default({}),
    external: ExternalsZ.default([]),
  }),
  z.object({
    kind: z.literal('host'),
    host: z.string().min(1),
  }),
  z.object({ kind: z.literal('live') }),
]);

const SourceInputZ = z
  .object({
    none: z.boolean().optional(),
    css: z.boolean().optional(),
    npm: z.string().optional(),
    version: z.string().optional(),
    host: z.string().optional(),
    live: z.boolean().optional(),
    local: z.boolean().optional(),
    deps: DepsZ.optional(),
    external: ExternalsZ.optional(),
  })
  .superRefine((val, ctx) => {
    const modes = [
      val.none === true,
      val.css === true,
      val.npm !== undefined,
      val.host !== undefined,
      val.live === true || val.local === true,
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
    if (val.live || val.local) return { kind: 'live' };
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

const AdditionalModuleInputZ = z
  .object({
    npm: z.string().min(1),
    version: z.string().regex(EXACT_SEMVER, EXACT_SEMVER_MESSAGE),
    deps: DepsZ.optional(),
    external: ExternalsZ.optional(),
    scope: z.array(z.string().min(1)).optional(),
    scopeNamespace: z.string().min(1).optional(),
  })
  .transform((val) => {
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

const ThemeModeZ = z.enum(['light', 'dark']);

const ShadcnThemeZ = z
  .object({
    light: z.record(z.string().min(1), z.string()).default({}),
    dark: z.record(z.string().min(1), z.string()).default({}),
  })
  .default({ light: {}, dark: {} });

const AssetZ = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z_$][\w$]*$/, 'asset name must be a valid JS identifier'),
  url: z.string().url(),
});

const BuildZ = z.object({
  // Optional because `entrySource` can supply it inline; the daemon enforces
  // that exactly one is present.
  entry: z.string().min(1).optional(),
  entrySource: z.string().min(1).optional(),
  framework: z.union([z.literal('react'), z.literal('vue')]),
  frame: z.string().min(1).optional(),
  // Inline frame wrapper source; mirror of BuildZ in
  // src/adapters/yamlSchema.ts. Mutually exclusive with `frame`, enforced by
  // the daemon rather than the schema.
  frameSource: z.string().min(1).optional(),
  frameLanguage: z
    .union([z.literal('tsx'), z.literal('jsx'), z.literal('vue')])
    .optional(),
  // Vue app-install hook; mirror of BuildZ in src/adapters/yamlSchema.ts.
  // Mutually exclusive with each other, enforced by the daemon.
  frameInstall: z.string().min(1).optional(),
  frameInstallSource: z.string().min(1).optional(),
  // Extra Vite plugins; mirror of BuildZ in src/adapters/yamlSchema.ts.
  // These were missing from both mirrors until 2026-09-02. The objects are
  // non-strict, so the key was silently stripped rather than rejected, which
  // is the failure mode the mirrors exist to prevent.
  plugins: z.string().min(1).optional(),
  pluginsSource: z.string().min(1).optional(),
  extraPackages: z.record(z.string().min(1), z.string().min(1)).optional(),
});

const DesignSystemYamlZ = z.object({
  name: z.string().min(1).optional(),
  // System-level design docs (Markdown); mirror of `src/adapters/yamlSchema.ts`.
  docs: z.string().optional(),
  source: SourceInputZ,
  scope: z.array(z.string().min(1)).default([]),
  build: BuildZ.optional(),
  scopeNamespace: z.string().min(1).optional(),
  additionalModules: z.array(AdditionalModuleInputZ).default([]),
  peers: z.array(PeerZ).default([]),
  providers: z.array(ProviderZ).default([]),
  themeModes: z.array(ThemeModeZ).default([]),
  styleCache: StyleCacheZ,
  stylesheets: z.array(z.string().min(1)).default([]),
  fonts: z.array(FontZ).default([]),
  assets: z.array(AssetZ).default([]),
  globalCss: z.string().default(''),
  shadcnTheme: ShadcnThemeZ,
  tailwind: TailwindZ,
  tokens: TokensZ,
  components: z.array(ComponentZ).default([]),
  fallbackProps: z.array(PropSchemaZ).default([]),
  // Text-style presets. Must mirror `src/adapters/yamlSchema.ts`'s
  // `typography` field exactly (the two schemas are kept in lock-step).
  typography: z
    .array(
      z.object({
        label: z.string().min(1),
        snippet: z.string().min(1),
        description: z.string().optional(),
      }),
    )
    .default([]),
});

export type ParseError = { path: string; message: string };
export type ParseResult =
  | { ok: true }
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
  if (result.success) return { ok: true };
  return {
    ok: false,
    errors: result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}
