// `length`: single CSS length (number + unit), rendered with LengthInput.
// `text`: free-form CSS value (`1 1 auto`, `Inter, sans-serif`, `1px solid #ccc`, unitless numbers).
// `color`: color picker.
// `select`: fixed enum (segmented control).
// `number`: reserved for future numeric-only editors.
export type CssEditor = 'length' | 'text' | 'color' | 'select' | 'number';

export type CssTokenKind =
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

export interface CssPropertyDef {
    cssName: string;
    styleKey: string;
    label: string;
    editor: CssEditor;
    options?: { label: string; value: string }[];
    iconKey?: string;
    aliasPropNames?: string[];
    /** Adapter token list feeding this row's quick-picker, if any. */
    tokenKind?: CssTokenKind;
    /**
     * Optional predicate gating visibility based on effective `display`
     * (declared > computed > 'block').
     */
    showWhen?: (ctx: { display: string }) => boolean;
}

const isFlexContainer = (display: string) =>
    display === 'flex' || display === 'inline-flex';

export interface CssPropertyGroup {
    id: 'layout' | 'spacing' | 'appearance' | 'typography';
    label: string;
    properties: CssPropertyDef[];
}

export const CSS_PROPERTY_GROUPS: CssPropertyGroup[] = [
    {
        id: 'layout',
        label: 'Layout',
        properties: [
            {
                cssName: 'display',
                styleKey: 'display',
                label: 'Display',
                editor: 'select',
                options: [
                    { label: 'block', value: 'block' },
                    { label: 'flex', value: 'flex' },
                    { label: 'inline', value: 'inline-flex' },
                    { label: 'grid', value: 'grid' },
                    { label: 'none', value: 'none' },
                ],
            },
            { cssName: 'width', styleKey: 'width', label: 'Width', editor: 'length', iconKey: 'width' },
            { cssName: 'min-width', styleKey: 'minWidth', label: 'Min Width', editor: 'length', iconKey: 'width' },
            { cssName: 'max-width', styleKey: 'maxWidth', label: 'Max Width', editor: 'length', iconKey: 'width' },
            { cssName: 'height', styleKey: 'height', label: 'Height', editor: 'length', iconKey: 'height' },
            { cssName: 'min-height', styleKey: 'minHeight', label: 'Min Height', editor: 'length', iconKey: 'height' },
            { cssName: 'max-height', styleKey: 'maxHeight', label: 'Max Height', editor: 'length', iconKey: 'height' },
            // Flex-item properties are always shown because any element can be a flex child.
            { cssName: 'flex', styleKey: 'flex', label: 'Flex', editor: 'text' },
            { cssName: 'flex-shrink', styleKey: 'flexShrink', label: 'Shrink', editor: 'text' },
            { cssName: 'flex-grow', styleKey: 'flexGrow', label: 'Grow', editor: 'text' },
            {
                cssName: 'grid-template-columns',
                styleKey: 'gridTemplateColumns',
                label: 'Columns',
                editor: 'text',
                showWhen: ({ display }) => display === 'grid' || display === 'inline-grid',
            },
            // Grid-item property; always shown.
            { cssName: 'grid-column', styleKey: 'gridColumn', label: 'Column span', editor: 'text' },
            {
                cssName: 'flex-direction',
                styleKey: 'flexDirection',
                label: 'Direction',
                editor: 'select',
                options: [
                    { label: 'Row', value: 'row' },
                    { label: 'Column', value: 'column' },
                    { label: 'Row reverse', value: 'row-reverse' },
                    { label: 'Column reverse', value: 'column-reverse' },
                ],
                showWhen: ({ display }) => isFlexContainer(display),
            },
            {
                cssName: 'flex-wrap',
                styleKey: 'flexWrap',
                label: 'Wrap',
                editor: 'select',
                options: [
                    { label: 'No wrap', value: 'nowrap' },
                    { label: 'Wrap', value: 'wrap' },
                    { label: 'Wrap reverse', value: 'wrap-reverse' },
                ],
                showWhen: ({ display }) => isFlexContainer(display),
            },
            {
                cssName: 'justify-content',
                styleKey: 'justifyContent',
                label: 'Justify',
                editor: 'select',
                options: [
                    { label: 'Start', value: 'flex-start' },
                    { label: 'Center', value: 'center' },
                    { label: 'End', value: 'flex-end' },
                    { label: 'Space between', value: 'space-between' },
                    { label: 'Space around', value: 'space-around' },
                    { label: 'Space evenly', value: 'space-evenly' },
                ],
                showWhen: ({ display }) => isFlexContainer(display),
            },
            {
                cssName: 'align-items',
                styleKey: 'alignItems',
                label: 'Align items',
                editor: 'select',
                options: [
                    { label: 'Stretch', value: 'stretch' },
                    { label: 'Start', value: 'flex-start' },
                    { label: 'Center', value: 'center' },
                    { label: 'End', value: 'flex-end' },
                    { label: 'Baseline', value: 'baseline' },
                ],
                showWhen: ({ display }) => isFlexContainer(display),
            },
            {
                cssName: 'align-content',
                styleKey: 'alignContent',
                label: 'Align content',
                editor: 'select',
                options: [
                    { label: 'Stretch', value: 'stretch' },
                    { label: 'Start', value: 'flex-start' },
                    { label: 'Center', value: 'center' },
                    { label: 'End', value: 'flex-end' },
                    { label: 'Space between', value: 'space-between' },
                    { label: 'Space around', value: 'space-around' },
                ],
                showWhen: ({ display }) => isFlexContainer(display),
            },
        ],
    },
    {
        id: 'spacing',
        label: 'Spacing',
        properties: [
            { cssName: 'padding', styleKey: 'padding', label: 'Padding', editor: 'length', iconKey: 'padding', aliasPropNames: ['p'], tokenKind: 'spacing' },
            { cssName: 'padding-top', styleKey: 'paddingTop', label: 'Padding Top', editor: 'length', iconKey: 'padding', aliasPropNames: ['pt', 'py'], tokenKind: 'spacing' },
            { cssName: 'padding-right', styleKey: 'paddingRight', label: 'Padding Right', editor: 'length', iconKey: 'padding', aliasPropNames: ['pr', 'px'], tokenKind: 'spacing' },
            { cssName: 'padding-bottom', styleKey: 'paddingBottom', label: 'Padding Bottom', editor: 'length', iconKey: 'padding', aliasPropNames: ['pb', 'py'], tokenKind: 'spacing' },
            { cssName: 'padding-left', styleKey: 'paddingLeft', label: 'Padding Left', editor: 'length', iconKey: 'padding', aliasPropNames: ['pl', 'px'], tokenKind: 'spacing' },
            { cssName: 'margin', styleKey: 'margin', label: 'Margin', editor: 'length', iconKey: 'margin', aliasPropNames: ['m'], tokenKind: 'spacing' },
            { cssName: 'margin-top', styleKey: 'marginTop', label: 'Margin Top', editor: 'length', iconKey: 'margin', aliasPropNames: ['mt', 'my'], tokenKind: 'spacing' },
            { cssName: 'margin-right', styleKey: 'marginRight', label: 'Margin Right', editor: 'length', iconKey: 'margin', aliasPropNames: ['mr', 'mx'], tokenKind: 'spacing' },
            { cssName: 'margin-bottom', styleKey: 'marginBottom', label: 'Margin Bottom', editor: 'length', iconKey: 'margin', aliasPropNames: ['mb', 'my'], tokenKind: 'spacing' },
            { cssName: 'margin-left', styleKey: 'marginLeft', label: 'Margin Left', editor: 'length', iconKey: 'margin', aliasPropNames: ['ml', 'mx'], tokenKind: 'spacing' },
            { cssName: 'gap', styleKey: 'gap', label: 'Gap', editor: 'length', iconKey: 'gap', aliasPropNames: ['gap'], tokenKind: 'spacing' },
        ],
    },
    {
        id: 'appearance',
        label: 'Appearance',
        properties: [
            { cssName: 'background-color', styleKey: 'backgroundColor', label: 'Background', editor: 'color', tokenKind: 'color' },
            { cssName: 'border', styleKey: 'border', label: 'Border', editor: 'text' },
            { cssName: 'border-width', styleKey: 'borderWidth', label: 'Border Width', editor: 'length', tokenKind: 'borderWidth' },
            { cssName: 'border-radius', styleKey: 'borderRadius', label: 'Radius', editor: 'length', iconKey: 'radius', aliasPropNames: ['radius'], tokenKind: 'radii' },
            { cssName: 'box-shadow', styleKey: 'boxShadow', label: 'Shadow', editor: 'text', tokenKind: 'shadow' },
            { cssName: 'opacity', styleKey: 'opacity', label: 'Opacity', editor: 'text', tokenKind: 'opacity' },
            { cssName: 'z-index', styleKey: 'zIndex', label: 'Z-Index', editor: 'text', tokenKind: 'zIndex' },
            {
                cssName: 'cursor',
                styleKey: 'cursor',
                label: 'Cursor',
                editor: 'select',
                options: [
                    { label: 'Auto', value: 'auto' },
                    { label: 'Default', value: 'default' },
                    { label: 'Pointer', value: 'pointer' },
                    { label: 'Not allowed', value: 'not-allowed' },
                ],
            },
        ],
    },
    {
        id: 'typography',
        label: 'Typography',
        properties: [
            { cssName: 'color', styleKey: 'color', label: 'Color', editor: 'color', aliasPropNames: ['color'], tokenKind: 'color' },
            { cssName: 'font-family', styleKey: 'fontFamily', label: 'Font Family', editor: 'text', tokenKind: 'fontFamily' },
            { cssName: 'font-size', styleKey: 'fontSize', label: 'Font Size', editor: 'length', tokenKind: 'fontSize' },
            { cssName: 'font-weight', styleKey: 'fontWeight', label: 'Font Weight', editor: 'text', tokenKind: 'fontWeight' },
            { cssName: 'line-height', styleKey: 'lineHeight', label: 'Line Height', editor: 'text', tokenKind: 'lineHeight' },
            { cssName: 'letter-spacing', styleKey: 'letterSpacing', label: 'Letter Spacing', editor: 'length', tokenKind: 'letterSpacing' },
            {
                cssName: 'text-align',
                styleKey: 'textAlign',
                label: 'Text Align',
                editor: 'select',
                options: [
                    { label: 'Left', value: 'left' },
                    { label: 'Center', value: 'center' },
                    { label: 'Right', value: 'right' },
                    { label: 'Justify', value: 'justify' },
                ],
            },
            {
                cssName: 'text-transform',
                styleKey: 'textTransform',
                label: 'Transform',
                editor: 'select',
                options: [
                    { label: 'None', value: 'none' },
                    { label: 'Upper', value: 'uppercase' },
                    { label: 'Lower', value: 'lowercase' },
                    { label: 'Title', value: 'capitalize' },
                ],
            },
            {
                cssName: 'text-decoration-line',
                styleKey: 'textDecorationLine',
                label: 'Decoration',
                editor: 'select',
                options: [
                    { label: 'None', value: 'none' },
                    { label: 'Underline', value: 'underline' },
                    { label: 'Strike', value: 'line-through' },
                ],
            },
        ],
    },
];

/** Clamp to 0-255 and hex-pad (clips out-of-gamut OKLCH values). */
const channelToHex = (n: number): string => {
    const byte = Math.max(0, Math.min(255, Math.round(n * 255)));
    return byte.toString(16).padStart(2, '0');
};

/**
 * OKLab to sRGB hex (OKLab -> LMS -> linear sRGB + sRGB transfer function).
 * Implemented directly instead of via canvas `fillStyle` so it works without a
 * DOM and produces deterministic out-of-gamut clipping.
 */
const oklabToHex = (L: number, a: number, b: number): string => {
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    const gamma = (c: number) =>
        c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055;
    return `#${channelToHex(gamma(lr))}${channelToHex(gamma(lg))}${channelToHex(gamma(lb))}`;
};

/** `62.8%` -> 0.628, `0.628` -> 0.628, `none` -> 0. */
const parseColorComponent = (raw: string, percentBasis = 1): number => {
    const t = raw.trim();
    if (!t || t === 'none') return 0;
    if (t.endsWith('%')) return (parseFloat(t) / 100) * percentBasis;
    return parseFloat(t) || 0;
};

/**
 * Convert CSS color formats returned by getComputedStyle to "#rrggbb" for the
 * native color picker, or null if unsupported or fully transparent.
 * Handles `oklch()` / `oklab()` for Tailwind v4 palettes.
 */
export const cssColorToHex = (value: string | undefined | null): string | null => {
    if (!value) return null;
    const v = value.trim();
    if (!v) return null;
    const hexMatch = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hexMatch) {
        if (hexMatch[1].length === 3) {
            const [r, g, b] = hexMatch[1];
            return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
        }
        return v.toLowerCase();
    }
    const rgbMatch = v.match(/^rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
    if (rgbMatch) {
        const a = rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : 1;
        if (a === 0) return null;
        const toHex = (n: string) => parseInt(n, 10).toString(16).padStart(2, '0');
        return `#${toHex(rgbMatch[1])}${toHex(rgbMatch[2])}${toHex(rgbMatch[3])}`;
    }
    // oklch(L C H[ / A]) and oklab(L a b[ / A]). Components are space-separated
    // per CSS Color 4; the optional alpha follows a slash.
    const okMatch = v.match(/^(oklch|oklab)\s*\(([^)]*)\)$/i);
    if (okMatch) {
        const fn = okMatch[1].toLowerCase();
        const [coords, alphaRaw] = okMatch[2].split('/');
        if (alphaRaw !== undefined && parseColorComponent(alphaRaw) === 0) return null;
        const parts = coords.trim().split(/\s+/);
        if (parts.length < 3) return null;
        const L = parseColorComponent(parts[0]); // 0–1, or a percentage of 1
        if (fn === 'oklab') {
            // a/b percentages are relative to ±0.4 per CSS Color 4.
            return oklabToHex(L, parseColorComponent(parts[1], 0.4), parseColorComponent(parts[2], 0.4));
        }
        // C percentages are relative to 0.4; H is an angle in degrees.
        const C = parseColorComponent(parts[1], 0.4);
        const H = (parseFloat(parts[2]) || 0) * (Math.PI / 180);
        return oklabToHex(L, C * Math.cos(H), C * Math.sin(H));
    }
    return null;
};

/**
 * Unquotes a JS string literal from a style object value (e.g. `'20px'`, `"#ff0000"`).
 * Returns the raw source if it cannot be unquoted.
 */
export const unquoteStyleValueSource = (src: string | undefined): string => {
    if (src === undefined) return '';
    const trimmed = src.trim();
    if (
        (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
        (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
        return trimmed.slice(1, -1).replace(/\\(['"\\])/g, '$1');
    }
    return trimmed;
};

/**
 * Bidirectional `cssName` <-> `styleKey` maps derived from `CSS_PROPERTY_GROUPS`
 * (used by `classStyles.ts` and the Vue static `style` reader/writer).
 * Unlisted properties fall back to camelCase/kebab-case conversion.
 */
export const DECLARED_CSS_NAME_TO_STYLE_KEY: Record<string, string> = (() => {
    const out: Record<string, string> = {};
    for (const group of CSS_PROPERTY_GROUPS) {
        for (const prop of group.properties) out[prop.cssName] = prop.styleKey;
    }
    return out;
})();

const DECLARED_STYLE_KEY_TO_CSS_NAME: Record<string, string> = (() => {
    const out: Record<string, string> = {};
    for (const [cssName, styleKey] of Object.entries(DECLARED_CSS_NAME_TO_STYLE_KEY)) {
        if (!(styleKey in out)) out[styleKey] = cssName;
    }
    return out;
})();

/**
 * `min-width` -> `minWidth`. Custom properties (`--brand`) are returned
 * untouched to preserve case-sensitive names.
 */
export const cssNameToStyleKey = (cssName: string): string => {
    const declared = DECLARED_CSS_NAME_TO_STYLE_KEY[cssName];
    if (declared) return declared;
    if (cssName.startsWith('--')) return cssName;
    return cssName.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
};

/** `minWidth` → `min-width`. Inverse of `cssNameToStyleKey`. */
export const styleKeyToCssName = (styleKey: string): string => {
    const declared = DECLARED_STYLE_KEY_TO_CSS_NAME[styleKey];
    if (declared) return declared;
    if (styleKey.startsWith('--')) return styleKey;
    return styleKey.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
};
