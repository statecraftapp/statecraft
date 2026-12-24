// Structured DS-yaml extraction. Shared by the journey-worker (re-exported from
// `services/journey-worker/src/yamlScope.ts`) and Backend (the MCP write path,
// `backend/mcpWrite.ts`), so both validate state code against the same scope.
//
// v1 was regex-only and returned a flat `scope: string[]`. v2 parses the
// YAML properly (the worker already depends on `yaml`) and returns the
// full surface that downstream consumers need:
//   - validator inputs: scope (with `X as Y` aliases preserved as separate
//     entries), scopeNamespaces, bundleExports, framework
//   - prompt-enrichment inputs: components[] with snippet + props, tokens
//     (Phase 2 will surface tokens as CSS-var hints)
//
// The Backend `getDsForRun` query (backend/journeyImports.ts) already
// returns `{ yaml, framework, bundleExports }`. This module takes that
// response and parses the YAML.
//
// Compat: `extractScopeFromYaml(yaml)` is preserved for any caller that
// just wants the flat names (the original v1 behavior).

import { parse as yamlParse } from 'yaml';
import { normaliseAssetsFolder } from './handoffImages';

export interface DsComponentProp {
  name: string;
  type?: string;
  label?: string;
  defaultValue?: unknown;
  group?: string;
  options?: Array<{ label: string; value: string }>;
}

export interface DsComponentMeta {
  tagName: string;
  label?: string;
  description?: string;
  /** Longer Markdown usage prose (when to use this vs. another, gotchas). */
  usage?: string;
  /** External docs URL for this component. */
  docsUrl?: string;
  snippet?: string;
  category?: string;
  props: DsComponentProp[];
}

export interface DsTokens {
  colors?: Record<string, unknown>;
  spacing?: Record<string, unknown>;
  radii?: Record<string, unknown>;
  fontSizes?: Record<string, unknown>;
}

export interface ParsedDs {
  /** System-level design docs (Markdown) from the YAML's top-level `docs:`. */
  docs?: string;
  /** Component identifier names from `scope:` + `additionalModules[].scope`. Alias entries (`"X as Y"`) appear unchanged; the validator parses them. */
  scope: string[];
  /** `scopeNamespace:` + every `additionalModules[].scopeNamespace`. */
  scopeNamespaces: string[];
  /** Bundle's named exports as captured at publish time. From the Backend row, not the YAML. */
  bundleExports: string[];
  /**
   * Whether the DS's manifest declares a frame wrapper (a `build.frame` path
   * or inline `build.frameSource`). From the Backend row (stamped at publish
   * time), not the YAML, since the frame is build config, stripped from the
   * row's yaml. When true, the canvas wraps every state in the library's
   * theme/provider/global-CSS context, so the extract prompt steers the agent
   * away from reproducing app-wide base styles (body bg, base typography).
   */
  hasFrame: boolean;
  framework: 'react' | 'vue';
  /** Curated component metadata. May be empty if the YAML hasn't authored a components: block yet. */
  components: DsComponentMeta[];
  /** Token blocks — primarily for CSS-var prompt hints. */
  tokens: DsTokens;
  /**
   * True iff the row YAML sets `tailwind.render.enabled: true`, the exact gate
   * the frontend resolver uses to decide whether Tailwind is loaded into the
   * canvas frame (src/adapters/resolver.ts, buildFrameSrcdoc.ts). When false,
   * Tailwind utility classes the agent writes on plain HTML render nothing, so
   * chrome must be styled with inline `style={{}}` objects instead.
   *
   * This deliberately does not key off `cssEngine`, since it's stripped from
   * the row YAML by `strip_ci_only_blocks` and never reaches the worker.
   * Whether Tailwind is in-frame is the only thing that determines if utility
   * classes render, and `tailwind.render.enabled` captures exactly that.
   */
  tailwindInFrame: boolean;
  /** Coarse styling mode derived from `tailwindInFrame`; the single switch the
   *  prompt builders branch on. */
  stylingMode: 'tailwind' | 'inline';
  /** Published bundle JS download URL (from Backend storage). Null when the DS has no published bundle yet. */
  bundleJsUrl: string | null;
  /** Published bundle CSS download URL. Optional. */
  bundleCssUrl: string | null;
  /**
   * Repo-relative path to the manifest that builds this design system
   * (`statecraft.yaml` at the root for most, but not all). From the Backend
   * row, not the YAML. Its directory is the app root: the deterministic
   * chrome pre-read roots its candidate paths there, so a Vue app in `ui/`
   * or `web-frontend/` inside a larger repo is found at all. Null when the
   * row predates the column.
   */
  manifestPath: string | null;
  /**
   * `handoff.assetsFolder` from the YAML: the repository folder a code handoff
   * copies the design's images into. Absent when the YAML does not set it or
   * sets something that is not a folder inside the repository.
   */
  handoffAssetsFolder?: string;
}

interface RawDsYaml {
  docs?: unknown;
  scope?: unknown;
  scopeNamespace?: unknown;
  additionalModules?: unknown;
  components?: unknown;
  tokens?: unknown;
  tailwind?: unknown;
  handoff?: unknown;
}

interface RawAdditionalModule {
  scope?: unknown;
  scopeNamespace?: unknown;
}

interface RawComponent {
  tagName?: unknown;
  label?: unknown;
  description?: unknown;
  usage?: unknown;
  docsUrl?: unknown;
  snippet?: unknown;
  category?: unknown;
  props?: unknown;
}

interface RawComponentProp {
  name?: unknown;
  type?: unknown;
  label?: unknown;
  defaultValue?: unknown;
  group?: unknown;
  options?: unknown;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is string => typeof s === 'string' && s.length > 0);
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function parseDs(
  ds: {
    yaml: string;
    framework: 'react' | 'vue';
    bundleExports: string[];
    hasFrame?: boolean;
    bundleJsUrl?: string | null;
    bundleCssUrl?: string | null;
    manifestPath?: string | null;
  },
): ParsedDs {
  let raw: RawDsYaml | null = null;
  try {
    raw = yamlParse(ds.yaml) as RawDsYaml;
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== 'object') {
    return {
      scope: [],
      scopeNamespaces: [],
      bundleExports: ds.bundleExports ?? [],
      hasFrame: ds.hasFrame ?? false,
      framework: ds.framework,
      components: [],
      tokens: {},
      // Safe default: an absent/malformed YAML must not assume Tailwind.
      tailwindInFrame: false,
      stylingMode: 'inline',
      bundleJsUrl: ds.bundleJsUrl ?? null,
      bundleCssUrl: ds.bundleCssUrl ?? null,
      manifestPath: ds.manifestPath ?? null,
    };
  }

  const scope = asStringArray(raw.scope);
  const scopeNamespaces: string[] = [];
  const topNs = asString(raw.scopeNamespace);
  if (topNs) scopeNamespaces.push(topNs);

  if (Array.isArray(raw.additionalModules)) {
    for (const mod of raw.additionalModules as RawAdditionalModule[]) {
      if (mod && typeof mod === 'object') {
        for (const s of asStringArray(mod.scope)) scope.push(s);
        const ns = asString(mod.scopeNamespace);
        if (ns) scopeNamespaces.push(ns);
      }
    }
  }

  const components: DsComponentMeta[] = [];
  if (Array.isArray(raw.components)) {
    for (const c of raw.components as RawComponent[]) {
      if (!c || typeof c !== 'object') continue;
      const tagName = asString(c.tagName);
      if (!tagName) continue;
      const props: DsComponentProp[] = [];
      if (Array.isArray(c.props)) {
        for (const p of c.props as RawComponentProp[]) {
          if (!p || typeof p !== 'object') continue;
          const name = asString(p.name);
          if (!name) continue;
          const prop: DsComponentProp = { name };
          const t = asString(p.type);
          if (t) prop.type = t;
          const l = asString(p.label);
          if (l) prop.label = l;
          if (p.defaultValue !== undefined) prop.defaultValue = p.defaultValue;
          const g = asString(p.group);
          if (g) prop.group = g;
          if (Array.isArray(p.options)) {
            const opts: Array<{ label: string; value: string }> = [];
            for (const o of p.options as Array<Record<string, unknown>>) {
              if (!o || typeof o !== 'object') continue;
              const label = asString(o.label);
              const value = asString(o.value);
              if (label && value) opts.push({ label, value });
            }
            if (opts.length > 0) prop.options = opts;
          }
          props.push(prop);
        }
      }
      components.push({
        tagName,
        label: asString(c.label),
        description: asString(c.description),
        usage: asString(c.usage),
        docsUrl: asString(c.docsUrl),
        snippet: asString(c.snippet),
        category: asString(c.category),
        props,
      });
    }
  }

  const tokens: DsTokens =
    raw.tokens && typeof raw.tokens === 'object'
      ? (raw.tokens as DsTokens)
      : {};

  // `tailwind.render.enabled === true` is the same flag the frontend resolver
  // reads to inject Tailwind into the canvas frame. Anything else (absent
  // block, render disabled, build-only tailwind) means utility classes won't
  // render, so we treat the DS as inline-styling mode.
  const tw = raw.tailwind as { render?: { enabled?: unknown } } | undefined;
  const tailwindInFrame =
    !!tw && typeof tw === 'object' && tw.render?.enabled === true;
  const stylingMode: 'tailwind' | 'inline' = tailwindInFrame ? 'tailwind' : 'inline';

  const handoff = raw.handoff as { assetsFolder?: unknown } | undefined;
  const handoffAssetsFolder =
    handoff && typeof handoff === 'object'
      ? normaliseAssetsFolder(asString(handoff.assetsFolder)) ?? undefined
      : undefined;

  return {
    docs: asString(raw.docs),
    scope,
    scopeNamespaces,
    bundleExports: ds.bundleExports ?? [],
    hasFrame: ds.hasFrame ?? false,
    framework: ds.framework,
    components,
    tokens,
    tailwindInFrame,
    stylingMode,
    bundleJsUrl: ds.bundleJsUrl ?? null,
    bundleCssUrl: ds.bundleCssUrl ?? null,
    manifestPath: ds.manifestPath ?? null,
    ...(handoffAssetsFolder ? { handoffAssetsFolder } : {}),
  };
}

/**
 * Legacy v1 entry point, returns just the flat scope name list. Preserved
 * for any caller that imports the old name; new code should use `parseDs`.
 */
export function extractScopeFromYaml(yaml: string): string[] {
  const parsed = parseDs({ yaml, framework: 'react', bundleExports: [] });
  return parsed.scope;
}
