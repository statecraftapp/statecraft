// Gallery display metadata: the small display record the Template Gallery UI
// needs to differentiate a built-in design system (palette, framework,
// component/token counts, load kind) without downloading its YAML body.
//
// The derivation lives here, apart from the templates themselves, because it is
// only ever run at build time. `scripts/generate-gallery-meta.ts` imports it,
// parses all 35 built-in YAMLs once, and writes the result to
// `convex/builtinGalleryMeta.generated.ts`.
//
// It used to run at module load inside `builtinDesignSystems.ts`. That parsed
// 1.58 MB of YAML every time a cold Convex isolate imported the module, ~455 ms
// measured locally and more in Convex's isolate. `convex/designSystems.ts`
// imports that module, so every `designSystems:*` query paid it before its
// handler started. Convex counts module evaluation against the 1 s budget, which
// timed out `listForWorkspace` and put `listMetaForWorkspace` at 846 ms while
// reading only ~30 KB of rows. Nothing in `convex/` parses YAML at module load
// any more; keep it that way.

import YAML from 'yaml';

export type GalleryLoadKind = 'none' | 'css' | 'npm' | 'host' | 'live';

export interface GalleryDisplayMeta {
  /** 'vue' when the YAML pins a `vueVersion`, else 'react'. */
  framework: 'react' | 'vue';
  /** How the system loads. Mirrors `source.*` in the input YAML. */
  loadKind: GalleryLoadKind;
  /** Primary npm package (only when `loadKind === 'npm'`), for the badge title. */
  npmPackage?: string;
  componentCount: number;
  tokenCount: number;
  /** First up-to-5 declared colour token values, for the palette chip. */
  paletteColors: string[];
}

const EMPTY_META: GalleryDisplayMeta = {
  framework: 'react',
  loadKind: 'none',
  componentCount: 0,
  tokenCount: 0,
  paletteColors: [],
};

/**
 * Derive one template's display meta from its YAML. Parsing is defensive: a
 * malformed template degrades to empty meta rather than failing the generator.
 */
export function deriveGalleryMeta(yaml: string): GalleryDisplayMeta {
  let parsed: unknown;
  try {
    parsed = YAML.parse(yaml);
  } catch {
    return EMPTY_META;
  }
  if (!parsed || typeof parsed !== 'object') return EMPTY_META;
  const doc = parsed as Record<string, unknown>;

  // Load kind. The input YAML uses shorthand keys (see `SourceInputZ`) rather
  // than a discriminant `kind`, so infer from which key is present.
  let loadKind: GalleryLoadKind = 'none';
  let npmPackage: string | undefined;
  const source = doc.source;
  if (source && typeof source === 'object') {
    const s = source as Record<string, unknown>;
    if (typeof s.npm === 'string') {
      loadKind = 'npm';
      npmPackage = s.npm;
    } else if (typeof s.host === 'string') {
      loadKind = 'host';
    } else if (s.live === true) {
      loadKind = 'live';
    } else if (s.css === true) {
      loadKind = 'css';
    } else if (s.none === true) {
      loadKind = 'none';
    }
  }

  // Token count across every category + the colour palette for the chip.
  let tokenCount = 0;
  const paletteColors: string[] = [];
  const tokens = doc.tokens;
  if (tokens && typeof tokens === 'object') {
    for (const [category, map] of Object.entries(tokens as Record<string, unknown>)) {
      if (!map || typeof map !== 'object') continue;
      const values = Object.values(map as Record<string, unknown>);
      tokenCount += values.length;
      if (category === 'colors') {
        for (const v of values) if (typeof v === 'string' && v) paletteColors.push(v);
      }
    }
  }

  const componentCount = Array.isArray(doc.components) ? doc.components.length : 0;

  return {
    framework: doc.vueVersion ? 'vue' : 'react',
    loadKind,
    npmPackage,
    componentCount,
    tokenCount,
    paletteColors: paletteColors.slice(0, 5),
  };
}
