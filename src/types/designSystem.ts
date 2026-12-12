import React from 'react';

export type PropTokenKind =
    | 'color'
    | 'spacing'
    | 'radii'
    | 'fontFamily'
    | 'fontSize'
    | 'fontWeight'
    | 'lineHeight'
    | 'letterSpacing'
    | 'shadow'
    | 'borderWidth'
    | 'breakpoint'
    | 'zIndex'
    | 'opacity'
    | 'duration'
    | 'easing';

export interface PropSchema {
    name: string;
    /**
     * Baseline value types (`string` / `number` / `boolean` / `expression`)
     * render generic inputs. The typed kinds render specialized pickers:
     *   - `color` — color swatch + hex input, dropdown scoped to `tokens.colors`
     *   - `token` — free-text input + dropdown scoped to `tokens.<tokenKind>s`
     *     (e.g. `tokenKind: 'fontSize'` → `tokens.fontSizes`)
     *   - `icon` — grid of live icon components sourced from the JSX scope
     *     key named in `iconSource` (usually an additionalModule's namespace,
     *     e.g. `@radix-ui/react-icons` bound as `Icons`)
     */
    type: 'string' | 'number' | 'boolean' | 'expression' | 'color' | 'token' | 'icon';
    /** Required when `type: 'token'`; ignored otherwise. */
    tokenKind?: PropTokenKind;
    /**
     * Wraps the prop's editor in a breakpoint tab strip. Each tab edits the
     * value at one breakpoint (from `tokens.breakpoints`). Serialises to an
     * object literal (`p={{ initial: '4', md: '8' }}`) once more than one
     * breakpoint has a value; collapses to scalar when only the base does.
     */
    responsive?: boolean;
    /** For `type: icon` — scope key where icon components live. */
    iconSource?: string;
    /** For `type: icon` — restrict to these names (else lists all components). */
    iconNames?: string[];
    label: string;
    /** If provided, renders a SegmentedControl */
    options?: { label: string; value: string | number | boolean }[];
    /** If provided, renders an IconToggleGroup. iconKey maps to a built-in icon registry. */
    iconOptions?: { value: string; iconKey: string; title: string }[];
    defaultValue?: string | number | boolean;
    group?: 'layout' | 'typography' | 'appearance' | 'content' | 'state';
}

export interface ComponentDefinition {
    /** Display name in the insertion menu */
    label: string;
    /** JSX tag name, e.g. "Button" or "TextField.Root" */
    tagName: string;
    /** Category for the insertion dropdown: "Containers", "Text", etc. */
    category: string;
    /** JSX snippet inserted when chosen from the toolbar */
    snippet: string;
    /** Short one-line description shown next to the component's name in the
     *  insertion menu and the properties-panel header. */
    description?: string;
    /** Longer Markdown usage prose (when to use this vs. another component,
     *  gotchas, do's/don'ts) handed to the design agents. Not clipped like
     *  `description`; keep it bounded. */
    usage?: string;
    /** External docs URL. Surfaces as a link in the properties panel. */
    docsUrl?: string;
    /** Tag names that must be present somewhere in the tree for this
     *  component to function (e.g. Radix's `TooltipProvider`). Not enforced;
     *  shown as a hint. */
    requires?: string[];
    /** Property schema for the PropertiesPanel */
    props: PropSchema[];
}

/**
 * A declared text style, the building block of a design system's `typography:`
 * block. Each entry powers the Text tool's style dropdown (the `snippet` is
 * dropped on the canvas) and the inspector's text-style switcher (re-styles a
 * selected text element to this snippet, preserving its text content). The
 * snippet can be a DS component (`<Heading size="9">Text</Heading>`), a prop
 * preset of one (`<Text size="1" color="gray">Text</Text>`), or classname'd
 * HTML (`<p className="eyebrow">Text</p>`), whichever the DS styles text with.
 */
export interface TypographyStyle {
    /** Designer-facing label, e.g. "Heading 1", "Body", "Caption". */
    label: string;
    /** JSX snippet inserted / applied when this style is chosen. */
    snippet: string;
    /** Optional one-line authoring hint. */
    description?: string;
}

export interface ColorToken {
    /** Human-readable label shown in tooltips and pickers, e.g. "Brand Primary" */
    name: string;
    /** CSS color string written wherever this token is applied, e.g. "#e5484d" */
    value: string;
}

export interface LengthToken {
    /** Short label shown on the chip, e.g. "md" or "4" */
    name: string;
    /** CSS length string written when selected, e.g. "16px" */
    value: string;
}

export interface FontSpec {
    /** Font family name. Double-quote if it contains spaces when using in CSS. */
    family: string;
    /**
     * Either a stylesheet URL (Google Fonts / Fontshare / any `.css`) or a
     * direct font file (`.woff2`, `.woff`, `.ttf`, `.otf`). The former emits
     * as `<link rel="stylesheet">`, the latter as an `@font-face` rule.
     */
    url: string;
    /** Only used when `url` points at a font file. */
    weight?: string;
    style?: string;
    display?: string;
}

export interface DesignSystemTokens {
    colors?: ColorToken[];
    /** Overrides for `colors` when the preview is in dark mode. */
    colorsDark?: ColorToken[];
    spacing?: LengthToken[];
    radii?: LengthToken[];
    fontFamilies?: LengthToken[];
    fontSizes?: LengthToken[];
    fontWeights?: LengthToken[];
    lineHeights?: LengthToken[];
    letterSpacing?: LengthToken[];
    shadows?: LengthToken[];
    borderWidths?: LengthToken[];
    breakpoints?: LengthToken[];
    zIndex?: LengthToken[];
    opacity?: LengthToken[];
    durations?: LengthToken[];
    easings?: LengthToken[];
}

export type ThemeMode = 'light' | 'dark';

export interface DesignSystemAdapter {
    /** Unique ID — the Convex row id for the backing design system. */
    id: string;
    /**
     * Stable key for the built-in template this adapter was seeded from,
     * e.g. 'shadcn', 'radix-ui'. Lets legacy projects whose stored
     * `designSystemId` is one of those strings resolve to the current
     * Convex-backed adapter.
     */
    builtinKey?: string;
    /**
     * Provenance only, set when the backing row is a dated clone of a gallery
     * built-in (the template `key`, e.g. 'grommet'). Never used for adapter
     * resolution. It is purely classification, so the new-project DS picker can
     * tell an installed clone apart from an honest import of the same name
     * (issue #182). Absent for user-authored/imported rows.
     */
    installedFromBuiltinKey?: string;
    /**
     * Convex `_creationTime` of the backing row, in milliseconds since
     * epoch. Used by the project-create dropdown to order user-authored
     * design systems oldest → newest. Absent on legacy adapters that
     * predate this field (treat as 0 for sorting).
     */
    createdAt?: number;
    /** Display name */
    name: string;
    /**
     * System-level design documentation (Markdown) authored on the DS YAML's
     * top-level `docs:` field: principles and do's/don'ts handed to the
     * design agents alongside the component catalog. Absent when the DS
     * declares none.
     */
    docs?: string;
    /**
     * Set when this adapter is backing a PR-review preview row. PR-review v2
     * mints an ephemeral `designSystems` row per (PR, headSha) and keeps it
     * alive past the run's terminal state so preview links stay viewable,
     * since the editor needs the adapter resolvable for rendering. The DS
     * picker UIs (Home create-project dropdown, journey-import repo form,
     * Design Systems route gallery) filter on this so ephemerals don't clutter
     * the workspace's normal DS list. See `convex/designSystems.ts::listForWorkspace`
     * comment for the resolution vs. presentation split.
     */
    prReviewRunId?: string;
    /**
     * Set when this row is a component-editing preview of another design system
     * (issue #164). Points at the parent's row id. Picker UIs filter these out;
     * the editor uses them to offer a Live ⇄ Preview toggle.
     */
    previewOfDesignSystemId?: string;
    /**
     * The component names this preview bundle was built from. Set alongside
     * `previewOfDesignSystemId`; absent on every other row.
     *
     * Carried on the adapter so a comment written while previewing can record
     * what was in view without a second query (issue #164, decision 6).
     */
    previewCoveredComponents?: string[];
    /**
     * Authoring framework the components in this DS are written in. A project
     * can only pick a DS whose framework matches its own. Optional for
     * back-compat with cached/in-flight adapters that predate Vue support;
     * consumers must treat absent as 'react'.
     */
    framework?: 'react' | 'vue';
    /** Component references for react-live scope */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    scope: Record<string, any>;
    /** Component definitions for insertion and property editing */
    components: ComponentDefinition[];
    /**
     * Optional wrapper component rendered around the LivePreview.
     * Used for theme providers (e.g. Radix Theme, MUI ThemeProvider). Reads
     * `themeMode` from DesignSystemContext internally so any `$mode`-marked
     * provider props switch reactively; single-mode adapters ignore it.
     */
    ThemeWrapper?: React.ComponentType<{ children: React.ReactNode }>;
    /**
     * Theme modes this adapter supports. Empty or single-element means no
     * toggle is shown; two elements ([light, dark]) enables the host's mode
     * switch.
     */
    themeModes?: ThemeMode[];
    /** Fallback prop schema for components not explicitly defined */
    fallbackProps?: PropSchema[];
    /**
     * Declared text styles (from the YAML `typography:` block). Drives the Text
     * tool's style dropdown and the inspector's text-style switcher. Empty/absent
     * → the editor falls back to the plain-HTML role list (`TEXT_ROLES`).
     */
    typography?: TypographyStyle[];
    /** Design tokens the adapter exposes to the Properties panel */
    tokens?: DesignSystemTokens;
    /**
     * Stylesheet URLs injected into a state frame's iframe `<head>`.
     * Produced via `new URL('./file.css?url', import.meta.url).href` so Vite
     * resolves them in dev and production.
     */
    frameStylesheets?: string[];
    /**
     * Engineer-authored wrapper component, exported as `frameComponent` from
     * the loaded bundle. Slots between `ThemeWrapper` (YAML providers) and
     * `LiveProvider` (rendered JSX) so the engineer's `<ThemeProvider>` /
     * `<QueryClientProvider>` / route mocks etc. wrap every state's preview.
     * Primarily used by `kind: live` design systems where the daemon bakes
     * the engineer's wrapper file into the bundle as a named export, but any
     * source kind that exports `frameComponent` from its module will pick it
     * up automatically.
     */
    frameComponent?: React.ComponentType<{ children: React.ReactNode }>;
    /**
     * Raw CSS injected into the state frame's iframe `<head>` via a <style>
     * tag. Used by custom design systems to provide globals like font imports,
     * CSS variables, or third-party resets. Scoped to the iframe, cannot leak.
     */
    frameGlobalCss?: string;
    /**
     * Auto-generated CSS variables for every `tokens.<category>` entry, e.g.
     * `--color-gray`, `--space-1`, `--font-size-lg`. Emitted in the iframe
     * head before `frameGlobalCss` so user CSS can override. Dark-mode
     * variants (from `tokens.colorsDark`) are emitted under
     * `[data-theme="dark"]`.
     */
    frameTokensCss?: string;
    /**
     * Fonts loaded into each preview iframe. CSS URLs emit as
     * `<link rel="stylesheet">`; direct font files emit as `@font-face` rules.
     */
    frameFonts?: FontSpec[];
    /**
     * Tailwind Play CDN configuration, if the design system opts in. The
     * iframe loads the Play CDN script from `/vendor/`, writes `tailwind.config`
     * before eval, and injects a `<style type="text/tailwindcss">` for
     * user-defined utilities. Preflight works naturally because it only
     * affects the iframe document.
     */
    frameTailwind?: {
        enabled: boolean;
        config?: Record<string, unknown>;
        customCss?: string;
    };
    /**
     * Vue-only: instructs the iframe to dynamically import this URL on
     * boot and use the result to populate the Vue scope (instead of the
     * parent realm doing the import via `dynamicEsmImport`). Set for any
     * Vue design system whose source kind requires loading a JS module
     * (`local`, `npm`, `url`). `css` and `none` Vue designs don't need
     * it.
     *
     * The import happens iframe-side because the bundle bare-imports
     * `vue`, which is only in the iframe's importmap (the host React
     * app's importmap doesn't include `vue`). Loading it parent-side
     * throws "specifier vue was not remapped". Even if it didn't, Vue
     * components built with the parent realm's runtime can't be rendered
     * by the iframe's runtime (cross-realm singleton constraint; see
     * comments in `buildVueFrameSrcdoc.ts`).
     *
     * For React + every source kind, this stays undefined; React keeps
     * loading the bundle parent-side as before because `react` and
     * `react-dom` are in the host importmap.
     */
    vueIframeLoad?: {
        bundleJsUrl: string;
        /** YAML `scope[]` entries the iframe validates against the
         * loaded bundle's exports. Mismatches surface via the existing
         * `sc:vue-error` postMessage so the parent's _status.md Layer 2
         * pipeline picks them up. */
        scopeNames: string[];
        /** YAML `scopeNamespace`. When set, the iframe binds the entire
         * loaded module under this name (mirrors `buildScope`'s
         * namespace-alias behaviour). */
        scopeNamespace?: string;
        /** Optional exact Vue version (`vueVersion:` / `--vue-version`).
         * Swaps the iframe importmap's `vue` esm.sh URL to this version so the
         * runtime matches the version the bundle's SFCs were compiled against
         * (the scratch `@vue/compiler-sfc` is pinned to the same value).
         * `undefined` → host `DEFAULT_VUE_VERSION` (issue #177). */
        vueVersion?: string;
        /** DS-declared peers (YAML `peers:`, Mechanism 2), merged into the
         * iframe importmap by `buildFrameImportmapEntries`, which lets them
         * override any host pin that is not `locked` (issue #276).
         *
         * Externalising and the importmap entry are the two halves of one
         * contract — `computeBaseExternals` for `kind: npm`/`url`,
         * `default_externals` for `kind: live` — so without this the bare
         * import has nothing to resolve against and the frame goes blank with
         * `Module name, '<spec>' does not resolve to a valid URL`. React has
         * carried this since the iframe path landed; Vue did not until
         * 2026-09-02, and nothing could catch it. The agent render harness
         * resolves peers from the worker's own `node_modules`, so an override
         * is still invisible to it, and `scripts/check-peer-parity.ts` only
         * sees the static `HOST_PEERS` table, never a design system's own
         * YAML. */
        peers?: Array<{ specifier: string; url: string }>;
        /** Packages the bundle itself provides, as specifier to URL: the
         * design system's own Vue, with its template compiler, built by its
         * own bundler. It replaces the host's esm.sh Vue in the frame's
         * importmap, so frames and components share one Vue. Absent for
         * bundles from the built-in bundler. */
        ownPeers?: Record<string, string>;
        /** Scripts to run before the bundle, in order. Set only when the frame
         * loads from the design system's dev server. */
        preambles?: string[];
        /** The dev server's address, including any path it is served under,
         * when the frame loads from it. Frames post their code there. */
        devServerOrigin?: string;
    };
    /**
     * Fields `reactIframeLoad` carries that `vueIframeLoad` deliberately does
     * not, so the next person adding one to either has a prompt to consider
     * the other: `providers`, `additionalModules`, `cssWrappers` and `assets`.
     * All four describe a React provider/module tree the parent realm used to
     * rebuild; the Vue iframe reconstructs its own frame from the bundle's
     * `frameComponent` + `installFrame` instead and has no use for them.
     * `peers`, by contrast, is bundle resolution data and applies equally to
     * both, so its absence was a bug rather than a design decision.
     */
    /**
     * React state-isolation path (Proposal A). When present, the React state
     * frame loads the design-system bundle and reconstructs its scope +
     * provider tree inside the iframe's own realm, instead of the parent
     * realm pre-loading the module and reaching in via `createPortal`. This
     * is the React mirror of `vueIframeLoad`: everything here is serialisable
     * (URLs, names, YAML provider/css specs), so the iframe rebuilds the live
     * React components locally with its own `React`. Mounting is driven via
     * `window.__sc.mount` (see `reactLiveRuntime.ts` + `buildReactFrameSrcdoc`).
     *
     * Absent on the legacy shared-realm path, where the adapter instead
     * carries pre-resolved `scope` / `ThemeWrapper` / `CacheWrapper`.
     */
    reactIframeLoad?: ReactIframeLoad;
}

/**
 * Serialisable inputs the in-iframe React bootstrap needs to rebuild scope
 * and the provider/theme wrapper tree locally. Mirrors what the parent-realm
 * resolver builds today (`buildScope` / `resolveProviders` / `buildCssScope`),
 * but as plain data the iframe can act on with its own realm's React.
 */
export interface ReactIframeLoad {
    /** Primary bundle to dynamically import inside the iframe. Absent for
     * `kind: css` / `kind: none` (no JS module to load). */
    bundleJsUrl?: string;
    /** YAML `scope[]` names resolved against the bundle's exports. Supports
     * `Source as Alias` entries. */
    scopeNames: string[];
    /** When set, binds the entire bundle module under this name. */
    scopeNamespace?: string;
    /** Raw YAML provider specs (import names + props with `$ref`/`$factory`/
     * `$mode` markers + siblings). Resolved against the loaded module inside
     * the iframe. */
    providers?: ReactProviderSpec[];
    /** Extra esm.sh modules to load and merge into scope by name. */
    additionalModules?: Array<{
        url: string;
        scopeNames: string[];
        scopeNamespace?: string;
    }>;
    /** `kind: css` wrapper specs the iframe materialises into React
     * components with its own `React.createElement`. */
    cssWrappers?: ReactCssWrapperSpec[];
    /** Asset URL map exposed to snippets as `assets.<name>`. */
    assets?: Record<string, string>;
    /** DS-declared peer importmap entries. Merged into the iframe's own
     * importmap by `buildFrameImportmapEntries` so bare specifiers in the
     * bundle (e.g. `@tanstack/react-query`) resolve inside the iframe realm,
     * and so a non-locked host pin can be overridden (issue #276 —
     * styled-components v6 against the host's v5). Used to live in the parent
     * document's importmap, but the parent no longer evaluates the bundle. */
    peers?: Array<{ specifier: string; url: string }>;
    /** Shared packages the bundle itself provides, as specifier to URL: the
     * design system's own React, react-dom and routers, built by its own
     * bundler. They replace the host's esm.sh pins in the frame's importmap,
     * locked ones included, so the frame runs one React: the design system's.
     * Absent for bundles from the built-in bundler. */
    ownPeers?: Record<string, string>;
    /** Scripts to run before the bundle, in order. Set only when the frame
     * loads from the design system's dev server: Vite's client, for hot
     * updates, and React Fast Refresh's setup. */
    preambles?: string[];
    /** The dev server's address, including any path it is served under, when
     * the frame loads from it. Frames post their code there as it changes. */
    devServerOrigin?: string;
}

/** The design system's dev server, as the daemon reports it. Paths are
 * relative to `origin`. See `devServer` in `convex/schema.ts`. */
export interface DevServerInfo {
    /** Empty when `basePath` is set. */
    origin: string;
    entry: string;
    peers: Array<{ specifier: string; path: string }>;
    preambles: string[];
    startedAtMs: number;
    /** On a team server, the signed path on the canvas address that the
     * server's proxy forwards to the dev server. */
    basePath?: string;
}

/** Serialisable provider spec: a structural subset of the YAML `providers[]`
 * entry, carried into the iframe for in-realm resolution. */
export interface ReactProviderSpec {
    import: string;
    props?: unknown;
    siblings?: Array<{ import: string; props?: unknown }>;
}

/** Serialisable `kind: css` component spec. The iframe rebuilds a React
 * component that renders `tag` with assembled className. Mirror of
 * `VueCssWrapperSpec`. */
export interface ReactCssWrapperSpec {
    __scKind: 'css-wrapper-react';
    tagName: string;
    tag: string;
    defaultClass?: string;
    variants: Record<string, string | Record<string, string>>;
    slots: Array<{ name: string; tag: string; className?: string }>;
}
