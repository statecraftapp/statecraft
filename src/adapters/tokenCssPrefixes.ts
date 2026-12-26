/**
 * Token category → CSS custom-property prefix.
 *
 * Shared by the editor resolver and the Node journey-worker (kept
 * dependency-free so both can import it). Adding a category here causes the
 * resolver to emit its variables automatically.
 */
export const TOKEN_CSS_PREFIX: Record<string, string> = {
    colors: '--color-',
    spacing: '--space-',
    radii: '--radius-',
    fontFamilies: '--font-family-',
    fontSizes: '--font-size-',
    fontWeights: '--font-weight-',
    lineHeights: '--line-height-',
    letterSpacing: '--letter-spacing-',
    shadows: '--shadow-',
    borderWidths: '--border-width-',
    breakpoints: '--breakpoint-',
    zIndex: '--z-',
    opacity: '--opacity-',
    durations: '--duration-',
    easings: '--easing-',
};

/**
 * Sanitize a token name into a safe CSS custom-property suffix without
 * changing its case. CSS variable names are case-sensitive, so a
 * source-faithful key like `textFaint` must stay `textFaint`
 * (→ `--color-textFaint`) to match what the design system's source defines.
 * Only characters illegal in an identifier collapse to `-`:
 * "Row reverse" → "Row-reverse", "in_progress" → "in-progress".
 *
 * Kept alongside the prefix map because a caller building a variable name needs
 * both, and separating them invites the two to drift.
 */
export function cssVarSuffix(name: string): string {
    return name
        .trim()
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/**
 * True when a token's value is a `var()` reading the same custom property it
 * declares (e.g. `--color-x: var(--color-x)`).
 *
 * Self-referential custom properties are invalid at computed-value time and
 * resolve to nothing; because the token overlay is emitted at `:root` after
 * the design system's stylesheet, this overrides and deletes the DS's own
 * value. Fallbacks (`var(--color-x, #f00)`) are invalid for the same reason
 * and are ignored when matching.
 */
export function isSelfReferentialTokenValue(property: string, value: string): boolean {
    const m = /^\s*var\(\s*(--[A-Za-z0-9_-]+)/.exec(value);
    return m !== null && m[1] === property;
}

/** One offending entry, for reporting. */
export interface SelfReferentialToken {
    /** Dotted path into the YAML, e.g. `tokens.colors.stuck-red`. */
    path: string;
    /** The custom property it declares, e.g. `--color-stuck-red`. */
    property: string;
}

/**
 * Every self-referential entry in a design system's `tokens:` and
 * `shadcnTheme:` blocks.
 *
 * Lives here, beside the prefix map, because the property name is
 * `prefix + cssVarSuffix(key)` and the check is only meaningful against the
 * name the resolver will actually emit. Dependency-free so the editor, the CLI
 * validator and the worker's schema mirror can all read one implementation.
 */
export function findSelfReferentialTokens(
    tokens: Record<string, unknown> | undefined,
    shadcnTheme: { light?: Record<string, string>; dark?: Record<string, string> } | undefined,
): SelfReferentialToken[] {
    const out: SelfReferentialToken[] = [];
    for (const [category, map] of Object.entries(tokens ?? {})) {
        if (!map || typeof map !== 'object') continue;
        // `colorsDark` is a parallel override of the colour space rather than a
        // category of its own, so it borrows the colour prefix — the same way
        // the resolver emits it.
        const prefix = TOKEN_CSS_PREFIX[category] ?? (category === 'colorsDark' ? TOKEN_CSS_PREFIX.colors : undefined);
        if (!prefix) continue;
        for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
            if (typeof value !== 'string') continue;
            const suffix = cssVarSuffix(key);
            if (!suffix) continue;
            const property = `${prefix}${suffix}`;
            if (isSelfReferentialTokenValue(property, value)) {
                out.push({ path: `tokens.${category}.${key}`, property });
            }
        }
    }
    // `shadcnTheme` is the same exposure through a different key space: names
    // pass through with a leading `--` rather than taking a category prefix.
    for (const mode of ['light', 'dark'] as const) {
        for (const [key, value] of Object.entries(shadcnTheme?.[mode] ?? {})) {
            if (typeof value !== 'string') continue;
            const property = key.startsWith('--') ? key : `--${key}`;
            if (isSelfReferentialTokenValue(property, value)) {
                out.push({ path: `shadcnTheme.${mode}.${key}`, property });
            }
        }
    }
    return out;
}
