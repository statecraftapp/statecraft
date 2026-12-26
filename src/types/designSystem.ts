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
    /** Unique ID — the Backend row id for the backing design system. */
    id: string;
    /**
     * Stable key for the built-in template this adapter was seeded from,
     * e.g. 'shadcn', 'radix-ui'. Lets legacy projects whose stored
     * `designSystemId` is one of those strings resolve to the current
     * Backend-backed adapter.
     */
    builtinKey?: string;
    /**
     * Provenance only, set when the backing row is a clone of a gallery
     * built-in (template `key`, e.g. 'grommet'). Never used for adapter
     * resolution; lets the new-project DS picker distinguish an installed clone
     * from an independent import of the same name. Absent for user imports.
     */
    installedFromBuiltinKey?: string;
    /**
     * Backend `_creationTime` of the backing row, in milliseconds since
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
     * Set when backing an ephemeral PR-review preview row. Kept resolvable for
     * preview links; DS picker UIs filter these out (see
     * `backend/designSystems.ts::listForWorkspace`).
     */
    prReviewRunId?: string;
    /**
     * Set when this row is a component-editing preview of another design system.
     * Points at the parent's row id. Picker UIs filter these out; the editor
     * uses them to offer a Live ⇄ Preview toggle.
     */
    previewOfDesignSystemId?: string;
    /**
     * Component names this preview bundle was built from. Set alongside
     * `previewOfDesignSystemId` so comments written while previewing can record
     * what was in view without a second query.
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
     * Primarily used by live design systems where the daemon bakes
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
     * Vue-only: instructs the iframe to dynamically import `bundleJsUrl` on
     * boot to populate the Vue scope (used for `local`, `npm`, and `url`
     * sources). Runs iframe-side because `vue` is only in the iframe importmap
     * and Vue components must share the iframe's runtime realm (see
     * `buildVueFrameSrcdoc.ts`). Undefined for React and `css`/`none` Vue DSes.
     */
    vueIframeLoad?: {
        bundleJsUrl: string;
        /** YAML `scope[]` entries validated against the loaded bundle's exports;
         * mismatches surface via `sc:vue-error` postMessage. */
        scopeNames: string[];
        /** YAML `scopeNamespace`. When set, binds the entire loaded module under
         * this name (mirrors `buildScope`'s namespace-alias behaviour). */
        scopeNamespace?: string;
        /** Optional exact Vue version (`vueVersion:` / `--vue-version`).
         * Overrides the iframe importmap's `vue` pin to match the SFC compiler
         * version; `undefined` uses `DEFAULT_VUE_VERSION`. */
        vueVersion?: string;
        /** DS-declared peers (YAML `peers:`), merged into the iframe importmap
         * by `buildFrameImportmapEntries`, overriding non-locked host pins.
         * Must stay paired with bundle externalisation. */
        peers?: Array<{ specifier: string; url: string }>;
        /** Packages the bundle itself provides (specifier -> URL): the design
         * system's own Vue and template compiler, built by its own bundler.
         * Replaces the host's bundled Vue in the frame's importmap so frames
         * and components share one Vue. Absent for the built-in bundler. */
        ownPeers?: Record<string, string>;
        /** Scripts to run before the bundle, in order. Set only when the frame
         * loads from the design system's dev server. */
        preambles?: string[];
        /** The dev server's address, including any path it is served under,
         * when the frame loads from it. Frames post their code there. */
        devServerOrigin?: string;
    };
    /**
     * React state-isolation path. When present, the React state frame imports
     * the DS bundle and reconstructs scope + providers inside its own realm
     * (via `window.__sc.mount`; see `reactLiveRuntime.ts` and
     * `buildReactFrameSrcdoc`) instead of parent-realm `createPortal`.
     *
     * Carries `providers`, `additionalModules`, `cssWrappers`, and `assets`
     * that `vueIframeLoad` omits (Vue frames use `frameComponent` +
     * `installFrame`). Absent on the legacy shared-realm path.
     */
    reactIframeLoad?: ReactIframeLoad;
}

/**
 * Serialisable inputs the in-iframe React bootstrap needs to rebuild scope
 * and the provider/theme wrapper tree locally with its own realm's React.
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
    /** DS-declared peer importmap entries merged into the iframe's importmap by
     * `buildFrameImportmapEntries` so bare specifiers resolve in-realm and
     * non-locked host pins can be overridden. */
    peers?: Array<{ specifier: string; url: string }>;
    /** Shared packages the bundle itself provides (specifier -> URL): the
     * design system's own React, react-dom, and routers, built by its own
     * bundler. Replaces the host's bundled peer pins in the frame's importmap,
     * locked ones included, so the frame runs the design system's React.
     * Absent for the built-in bundler. */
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
 * relative to `origin`. See `devServer` in `backend/schema.ts`. */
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
