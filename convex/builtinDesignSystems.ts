/**
 * Registry of built-in design systems available to each workspace.
 *
 * Every template is installable from the Template Gallery UI; none are
 * auto-seeded. New workspaces start empty, and users browse and install the
 * libraries they want. The `group` field clusters entries in the gallery
 * ("Core", "Popular", "Enterprise", …). "Core" holds the reference
 * implementations users typically reach for first (Radix, MUI, Ant Design,
 * shadcn, Plain HTML) and renders at the top of the gallery.
 *
 * Once installed, a row carries a `builtinKey` and is protected (cannot be
 * renamed or deleted via the regular path). It stays in sync with the source
 * YAML on subsequent workspace loads, so upstream bug fixes and component
 * additions propagate into user workspaces automatically. Uninstalling happens
 * via `uninstallGalleryEntry`.
 *
 * To add a new entry: drop a YAML string under `convex/builtin/` and
 * register it below with a short description and a `group` tag.
 */

import { ANT_DESIGN_YAML } from './builtin/antDesign';
import { MATERIAL_UI_YAML } from './builtin/materialUi';
import { PLAIN_HTML_YAML } from './builtin/plainHtml';
import { RADIX_UI_YAML } from './builtin/radixUi';
import { SHADCN_YAML } from './builtin/shadcn';

import { ARCO_DESIGN_YAML } from './builtin/gallery/arcoDesign';
import { ARK_UI_YAML } from './builtin/gallery/arkUi';
// Base Web is temporarily pulled from the gallery: its Styletron engine isn't
// wired (renders unstyled) and datepicker/data-table fail on a date-fns
// transitive-dep resolution. File kept (./builtin/gallery/baseWeb) for re-add
// once the resolver can instantiate the Styletron engine. See gallery list below.
import { BLUEPRINT_YAML } from './builtin/gallery/blueprint';
import { BULMA_REACT_YAML } from './builtin/gallery/bulmaReact';
import { CARBON_YAML } from './builtin/gallery/carbon';
import { CHAKRA_UI_YAML } from './builtin/gallery/chakraUi';
import { EVERGREEN_YAML } from './builtin/gallery/evergreen';
import { FLOWBITE_REACT_YAML } from './builtin/gallery/flowbiteReact';
import { FLUENT_UI_YAML } from './builtin/gallery/fluentUi';
import { GEIST_UI_YAML } from './builtin/gallery/geistUi';
import { GESTALT_YAML } from './builtin/gallery/gestalt';
import { GROMMET_YAML } from './builtin/gallery/grommet';
import { HEADLESS_UI_YAML } from './builtin/gallery/headlessUi';
import { HERO_UI_YAML } from './builtin/gallery/heroUi';
import { JOY_UI_YAML } from './builtin/gallery/joyUi';
import { KONSTA_UI_YAML } from './builtin/gallery/konstaUi';
import { MANTINE_YAML } from './builtin/gallery/mantine';
import { POLARIS_YAML } from './builtin/gallery/polaris';
import { PRIMER_YAML } from './builtin/gallery/primer';
import { PRIME_REACT_YAML } from './builtin/gallery/primeReact';
import { REACT_ARIA_YAML } from './builtin/gallery/reactAria';
import { REACT_BOOTSTRAP_YAML } from './builtin/gallery/reactBootstrap';
// Adobe Spectrum is temporarily pulled from the gallery: esm.sh mis-serves
// @adobe/react-spectrum's internal `*_vars.css` module endpoints as raw
// text/css, so the browser refuses them as modules and the whole bundle fails
// to load. Not fixable from YAML/CSP; needs a host-bundle/different loading
// strategy. File kept (./builtin/gallery/reactSpectrum) for re-add. Same
// "esm.sh-incompatible" class as Base Web. See gallery list below.
import { REACTSTRAP_YAML } from './builtin/gallery/reactstrap';
// Reshaped is temporarily pulled from the gallery: esm.sh rebuilds it with
// different CSS-Module hashes than the published bundle.css (the hashes don't
// match the served JS) and injects no CSS, so no published stylesheet can
// style it. Needs a host-bundle approach. File kept (./builtin/gallery/
// reshaped, now pointing at the real dist/bundle.css URL) for re-add. Same
// esm.sh-incompatible class as Base Web / Adobe Spectrum. See gallery below.
import { RSUITE_YAML } from './builtin/gallery/rsuite';
import { SEMANTIC_UI_YAML } from './builtin/gallery/semanticUi';
import { THEME_UI_YAML } from './builtin/gallery/themeUi';
import { TREMOR_YAML } from './builtin/gallery/tremor';

export interface BuiltinTemplate {
  /** Stable key used to detect if this template has already been installed. */
  key: string;
  /** Display name of the design system. */
  name: string;
  /** Full YAML document. */
  yaml: string;
  /** Short description surfaced in the Template Gallery UI. */
  description?: string;
  /**
   * Group tag for the Template Gallery, clusters entries into sections
   * like "Core", "Popular", "Enterprise", etc. The "Core" group renders
   * first and holds the reference implementations users typically start
   * with (Radix, MUI, Ant Design, shadcn, Plain HTML).
   */
  group?: string;
}

export const BUILTIN_YAML_TEMPLATES: BuiltinTemplate[] = [
  // --- Core: reference implementations, rendered first in the gallery ---
  {
    key: 'shadcn',
    name: 'shadcn/ui',
    yaml: SHADCN_YAML,
    description: 'Tailwind + Radix recipes you copy into your repo — the modern default starter.',
    group: 'Core',
  },
  {
    key: 'radix-ui',
    name: 'Radix UI',
    yaml: RADIX_UI_YAML,
    description: 'Low-level accessible primitives — the building blocks for design systems like shadcn.',
    group: 'Core',
  },
  {
    key: 'material-ui',
    name: 'Material UI',
    yaml: MATERIAL_UI_YAML,
    description: "Google's Material Design — comprehensive React components on the emotion stack.",
    group: 'Core',
  },
  {
    key: 'ant-design',
    name: 'Ant Design',
    yaml: ANT_DESIGN_YAML,
    description: 'Enterprise-class UI library from Alibaba — broad component coverage out of the box.',
    group: 'Core',
  },
  {
    key: 'plain-html',
    name: 'Plain HTML',
    yaml: PLAIN_HTML_YAML,
    description: 'Native HTML elements — no library, no styling. The minimal escape hatch.',
    group: 'Core',
  },

  // --- Gallery: opt-in via the Template Gallery ---
  {
    key: 'chakra-ui',
    name: 'Chakra UI',
    yaml: CHAKRA_UI_YAML,
    description: 'Accessible, composable React components with an emotion-powered theme.',
    group: 'Popular',
  },
  {
    key: 'mantine',
    name: 'Mantine',
    yaml: MANTINE_YAML,
    description: 'Feature-packed React components & hooks built on CSS variables.',
    group: 'Popular',
  },
  {
    key: 'hero-ui',
    name: 'HeroUI',
    yaml: HERO_UI_YAML,
    description: 'Modern Tailwind-first React UI — the successor to NextUI.',
    group: 'Popular',
  },
  {
    key: 'fluent-ui',
    name: 'Fluent UI v9',
    yaml: FLUENT_UI_YAML,
    description: 'Microsoft\'s design language — components backed by Griffel CSS-in-JS.',
    group: 'Enterprise',
  },
  {
    key: 'react-bootstrap',
    name: 'React Bootstrap',
    yaml: REACT_BOOTSTRAP_YAML,
    description: 'The familiar Bootstrap 5 components, rebuilt in idiomatic React.',
    group: 'Classic',
  },
  {
    key: 'blueprint',
    name: 'Blueprint',
    yaml: BLUEPRINT_YAML,
    description: 'Palantir\'s dense, data-dense UI toolkit for desktop-style apps.',
    group: 'Enterprise',
  },
  {
    key: 'evergreen',
    name: 'Evergreen',
    yaml: EVERGREEN_YAML,
    description: 'Segment\'s design system — pragmatic, composable, easy to theme.',
    group: 'Classic',
  },
  {
    key: 'grommet',
    name: 'Grommet',
    yaml: GROMMET_YAML,
    description: 'Layout-first components with strong a11y defaults.',
    group: 'Classic',
  },
  {
    key: 'prime-react',
    name: 'PrimeReact',
    yaml: PRIME_REACT_YAML,
    description: '80+ components with themed CSS from the PrimeFaces team.',
    group: 'Enterprise',
  },
  {
    key: 'carbon',
    name: 'Carbon Design',
    yaml: CARBON_YAML,
    description: 'IBM\'s open-source design system for enterprise products.',
    group: 'Enterprise',
  },
  {
    key: 'geist-ui',
    name: 'Geist UI',
    yaml: GEIST_UI_YAML,
    description: 'Minimal, clean components inspired by Vercel\'s Geist design language.',
    group: 'Minimal',
  },
  {
    key: 'arco-design',
    name: 'Arco Design',
    yaml: ARCO_DESIGN_YAML,
    description: 'ByteDance\'s enterprise-grade React component library.',
    group: 'Enterprise',
  },
  {
    key: 'polaris',
    name: 'Shopify Polaris',
    yaml: POLARIS_YAML,
    description: 'Shopify\'s design system built for merchants and commerce surfaces.',
    group: 'Enterprise',
  },
  // Base Web is removed from the gallery for now. See the import comment above
  // (un-wired Styletron engine → unstyled; date-fns transitive break). Re-add
  // this entry once fixed.
  {
    key: 'theme-ui',
    name: 'Theme UI',
    yaml: THEME_UI_YAML,
    description: 'Constraint-based design with an emotion-powered theme spec.',
    group: 'Utility',
  },
  {
    key: 'rsuite',
    name: 'RSuite',
    yaml: RSUITE_YAML,
    description: 'Suite of React components for enterprise dashboards.',
    group: 'Enterprise',
  },
  {
    key: 'reactstrap',
    name: 'Reactstrap',
    yaml: REACTSTRAP_YAML,
    description: 'Bootstrap 5 components without the jQuery baggage.',
    group: 'Classic',
  },
  {
    key: 'gestalt',
    name: 'Gestalt',
    yaml: GESTALT_YAML,
    description: 'Pinterest\'s design system for web experiences.',
    group: 'Enterprise',
  },
  {
    key: 'tremor',
    name: 'Tremor',
    yaml: TREMOR_YAML,
    description: 'Tailwind-first dashboard primitives — charts, KPI cards, tables.',
    group: 'Dashboards',
  },
  {
    key: 'flowbite-react',
    name: 'Flowbite React',
    yaml: FLOWBITE_REACT_YAML,
    description: 'Prebuilt Tailwind components with Flowbite classes baked in.',
    group: 'Tailwind',
  },
  {
    key: 'ark-ui',
    name: 'Ark UI',
    yaml: ARK_UI_YAML,
    description: 'Unstyled, accessible primitives — bring your own styling.',
    group: 'Headless',
  },
  {
    key: 'react-aria',
    name: 'React Aria Components',
    yaml: REACT_ARIA_YAML,
    description: 'Adobe\'s unstyled, deeply accessible React primitives.',
    group: 'Headless',
  },
  {
    key: 'primer-react',
    name: 'Primer (GitHub)',
    yaml: PRIMER_YAML,
    description: 'GitHub\'s design system, styled-components-powered.',
    group: 'Enterprise',
  },
  // Reshaped is removed from the gallery for now. See the import comment above
  // (esm.sh CSS-Module hashes don't match the published CSS). Re-add once a
  // host-bundle/loading fix lands.
  {
    key: 'joy-ui',
    name: 'Joy UI',
    yaml: JOY_UI_YAML,
    description: 'MUI\'s modern sibling — same emotion stack, friendlier defaults.',
    group: 'Popular',
  },
  {
    key: 'semantic-ui',
    name: 'Semantic UI React',
    yaml: SEMANTIC_UI_YAML,
    description: 'The venerable Semantic UI toolkit, wrapped for React.',
    group: 'Classic',
  },
  {
    key: 'konsta-ui',
    name: 'Konsta UI',
    yaml: KONSTA_UI_YAML,
    description: 'Mobile-style iOS/Material components on Tailwind.',
    group: 'Mobile',
  },
  // Adobe Spectrum is removed from the gallery for now. See the import comment
  // above (esm.sh serves its CSS modules as text/css → bundle fails to load).
  // Re-add this entry once a host-bundle/loading fix lands.
  {
    key: 'headless-ui',
    name: 'Headless UI',
    yaml: HEADLESS_UI_YAML,
    description: 'Unstyled, fully accessible primitives from the Tailwind team.',
    group: 'Headless',
  },
  {
    key: 'bulma-react',
    name: 'Bulma',
    yaml: BULMA_REACT_YAML,
    description: 'Bulma CSS framework wrapped as React components.',
    group: 'Classic',
  },
];

export const GALLERY_TEMPLATES = BUILTIN_YAML_TEMPLATES;

export function findTemplate(key: string): BuiltinTemplate | undefined {
  return BUILTIN_YAML_TEMPLATES.find((t) => t.key === key);
}

// ---------------------------------------------------------------------------
// Gallery display metadata
//
// The Template Gallery UI differentiates systems by palette, framework,
// component/token counts, and load-kind. All of that is derivable from a
// template's YAML without loading its bundle, so `listGallery` omits the
// (large) YAML body from its payload.
//
// That derivation used to run here at module load, parsing all 1.58 MB of
// built-in YAML on every cold isolate (~455 ms measured). It is now precomputed
// by `scripts/generate-gallery-meta.ts` into a checked-in literal, regenerated
// on every `npm run dev` / `npm run build`. The derivation itself lives in
// `convex/lib/galleryMeta.ts`; see the note there for why this matters.
// ---------------------------------------------------------------------------

// `GALLERY_DISPLAY_META` is deliberately not re-exported from here: the
// generator imports this module to read the templates, so a back-reference to
// its own output would make the first generation impossible. Import it from
// `./builtinGalleryMeta.generated` directly.
export type { GalleryLoadKind, GalleryDisplayMeta } from './lib/galleryMeta';
