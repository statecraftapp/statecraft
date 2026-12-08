/**
 * Token category → CSS custom-property prefix.
 *
 * The single source of truth for how a design system's declared tokens become
 * CSS variables. Extracted from `resolver.ts` (issue #164) so the journey-worker
 * can import the same map rather than keep a copy: the component-inline prompt
 * hands the agent a token table so it writes `var(--color-brand)` instead of
 * `#0f766e`, and that table has to name variables exactly as the resolver emits
 * them or the frame references a variable that doesn't exist.
 *
 * Deliberately dependency-free (no React, no browser globals) so both the
 * editor bundle and the Node worker can import it, the same arrangement
 * `scripts/stateValidatorCore.ts` uses. Sharing one constant leaves nothing to
 * drift; a mirrored copy plus a drift check would.
 *
 * Add a category here and the resolver emits its variables automatically.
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
 * A token entry whose value is a `var()` reading the property that entry
 * itself declares.
 *
 * Issue #301. `tokensCssFromYaml` builds each custom property by prepending the
 * category prefix to the YAML key, so
 *
 * ```yaml
 * tokens:
 *   colors:
 *     stuck-red: "var(--color-stuck-red)"
 * ```
 *
 * emits `:root { --color-stuck-red: var(--color-stuck-red); }`. A
 * self-referential custom property is invalid at computed-value time, so it
 * resolves to nothing — **and because the overlay is emitted at `:root` after
 * the design system's own stylesheet, it overrides and therefore deletes the
 * value it was trying to pass through.** The author's intent is "keep the DS's
 * own value"; the effect is "remove it".
 *
 * Every signal stays green: the build succeeds, the bundle is fine, `_status.md`
 * says OK. On `mondaycom/vibe` this killed `--color-stuck-red`, `--space-8` and
 * `--font-size-h1` at once — white-on-white status cells and zero flex gaps.
 *
 * It is an easy mistake to make. Writing `var(--color-x)` as a token value
 * looks like aliasing and works fine whenever the name on the left differs from
 * the one inside `var()`. It breaks only when they are the same, which is
 * exactly what you type when you want the design system's own value. The
 * DS-import agent is prompted to read `:root { --color-…: … }` blocks straight
 * into `tokens:`, so this is a shape we actively generate.
 *
 * A fallback does not save it — `var(--color-x, #f00)` is invalid for the same
 * reason — so the fallback is ignored when matching.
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
