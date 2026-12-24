/**
 * Reading Tailwind utility classes into the Properties inspector's CSS model.
 *
 * # The problem
 *
 * The inspector reads declared styling from one place: the inline `style`
 * object on the AST node. A project authored in Tailwind has no inline styles
 * at all, because every visual decision is a utility class, so the panel shows
 * an element with 40 classes on it as entirely blank.
 *
 * # Why there is no table of utility values here
 *
 * The obvious implementation is a map from class name to CSS: `text-3xl` →
 * `font-size: 1.875rem`. That map is wrong the moment a design system
 * customises its theme, and it has to be re-derived for every Tailwind
 * release. Statecraft would be asserting what a class means while the user's
 * own stylesheet says otherwise.
 *
 * Instead we measure. `readStyle` mounts a throwaway element per candidate
 * class inside the state frame and reads its computed style back
 * ({@link ../../bridge/useFrameStyleBridge}). To turn "what this element
 * computes to" into "what this class sets", we probe one extra element with no
 * classes at all (the baseline) and diff. A property whose value differs from
 * baseline is one the class declared.
 *
 * The result is authoritative whatever produced the CSS: a Tailwind v3 build, a
 * v4 build, a runtime JIT, or a hand-written stylesheet that happens to use the
 * same names. The measurement is what the browser will apply. It also means
 * this file needs no maintenance when Tailwind changes its scales.
 *
 * Diffing cannot see a class that sets a property to the baseline value, such
 * as `p-0` when the baseline padding is already `0px`, or `flex-row` when `row`
 * is the initial value. Those read as "not declared". They are invisible rather
 * than wrong, and resolving them needs the slot table that class writing
 * requires anyway.
 */

import { DECLARED_CSS_NAME_TO_STYLE_KEY } from '../cssProperties'

/** One whitespace-separated token from a `class` / `className` string. */
export interface ClassToken {
    /** The token exactly as written, including any variant prefix. */
    raw: string
    /** The token with variant prefixes stripped; equals `raw` when there are none. */
    base: string
    /** `['md', 'hover']` for `md:hover:gap-8`; empty for a plain utility. */
    variants: string[]
    /** Position in the original class list, so writes can splice in place. */
    index: number
}

export interface ParsedClassName {
    /** Plain, unprefixed tokens: the ones the panel can read and edit. */
    base: ClassToken[]
    /**
     * Tokens deliberately left alone: variant-prefixed (`md:gap-8`,
     * `hover:bg-accent`) and anything else we won't touch. Preserved verbatim
     * on write. Dropping these would silently destroy responsive and
     * interaction styling.
     */
    passthrough: ClassToken[]
}

/**
 * Split a class string into tokens, separating plain utilities from
 * variant-prefixed ones.
 *
 * Variants are detected by a `:` outside square brackets. Brackets can
 * legitimately contain colons in an arbitrary value (`bg-[url(https://…)]`),
 * and splitting on those would mangle the token.
 */
export function parseClassName(className: string): ParsedClassName {
    const base: ClassToken[] = []
    const passthrough: ClassToken[] = []
    const tokens = className.split(/\s+/).filter(Boolean)

    tokens.forEach((raw, index) => {
        let depth = 0
        let lastColon = -1
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i]
            if (ch === '[' || ch === '(') depth++
            else if (ch === ']' || ch === ')') depth--
            else if (ch === ':' && depth === 0) lastColon = i
        }
        if (lastColon >= 0) {
            const token: ClassToken = {
                raw,
                base: raw.slice(lastColon + 1),
                variants: raw.slice(0, lastColon).split(':').filter(Boolean),
                index,
            }
            passthrough.push(token)
        } else {
            base.push({ raw, base: raw, variants: [], index })
        }
    })

    return { base, passthrough }
}

/**
 * Classes probed to decide whether a frame is styled by Tailwind at all.
 *
 * Chosen because each maps to a property the inspector already reads, and
 * because their meanings are stable across every Tailwind version. The gate is
 * positive evidence, a class name that behaves like Tailwind, rather than a
 * regex over class-name shapes. A regex would misread `statecraft-internal`'s
 * hand-written `.text-muted` as a colour token when it means something else
 * entirely.
 */
export const TAILWIND_SENTINELS: ReadonlyArray<{ className: string; cssName: string; expect: string }> = [
    { className: 'items-center', cssName: 'align-items', expect: 'center' },
    { className: 'justify-between', cssName: 'justify-content', expect: 'space-between' },
    { className: 'flex-col', cssName: 'flex-direction', expect: 'column' },
]

/** The baseline probe: an element with no classes, to diff every other against. */
export const BASELINE_PROBE = ''

/**
 * True when enough sentinels resolved to their canonical values that we can
 * treat this frame's stylesheet as Tailwind.
 *
 * Requires a majority rather than all three so a design system that overrides
 * one of them (or a build that legitimately didn't emit one) doesn't switch the
 * whole feature off. Requires more than one so a single coincidental class name
 * in an unrelated stylesheet can't switch it on.
 */
export function looksLikeTailwind(probed: Record<string, Record<string, string>>): boolean {
    const hits = TAILWIND_SENTINELS.filter(
        (s) => probed[s.className]?.[s.cssName] === s.expect,
    ).length
    return hits >= 2
}

/** Every cssName the panel exposes: the property set worth probing. */
export const PANEL_CSS_NAMES: readonly string[] = Object.keys(DECLARED_CSS_NAME_TO_STYLE_KEY)

export interface ClassStyleEntry {
    /** The computed value this class declares, as the browser resolved it. */
    value: string
    /** The class that declared it, shown in the panel so the source is legible. */
    className: string
}

/**
 * Fold probed class measurements into `styleKey → value`, in the panel's own
 * shape so `CssPropertyRow` / `SizeRow` / `SpacingBox` consume it unchanged.
 *
 * Later tokens win on a shared property, matching source order. That
 * approximates the real cascade, since Tailwind orders utilities by layer
 * rather than by their order in the attribute. It is right for the
 * overwhelmingly common case of one utility per property, and where it is wrong
 * the row still displays the computed value, which is never an approximation.
 */
export function classStyleEntries(
    tokens: readonly ClassToken[],
    probed: Record<string, Record<string, string>>,
    baseline: Record<string, string> | undefined,
): Record<string, ClassStyleEntry> {
    if (!baseline) return {}
    const out: Record<string, ClassStyleEntry> = {}
    for (const token of tokens) {
        const measured = probed[token.base]
        if (!measured) continue
        for (const [cssName, value] of Object.entries(measured)) {
            // Unchanged from an unclassed element ⇒ this class didn't set it.
            if (value === baseline[cssName]) continue
            const styleKey = DECLARED_CSS_NAME_TO_STYLE_KEY[cssName]
            if (!styleKey) continue
            out[styleKey] = { value, className: token.base }
        }
    }
    return out
}

/**
 * What one measured class declares, as `styleKey → value`: the properties
 * where it differs from an unclassed element.
 *
 * The same diff `classStyleEntries` folds over, exposed per-class because the
 * write path needs to know whether a class sets anything besides the edited
 * property. A class that also controls three other properties cannot be swapped
 * out without deciding what happens to them.
 */
export function diffAgainstBaseline(
    measured: Record<string, string> | undefined,
    baseline: Record<string, string>,
): Record<string, string> {
    const out: Record<string, string> = {}
    if (!measured) return out
    for (const [cssName, value] of Object.entries(measured)) {
        if (value === baseline[cssName]) continue
        const styleKey = DECLARED_CSS_NAME_TO_STYLE_KEY[cssName]
        if (styleKey) out[styleKey] = value
    }
    return out
}

/** Per-class view of what the element's own classes declare. */
export function classSetsByToken(
    tokens: readonly ClassToken[],
    probed: Record<string, Record<string, string>>,
    baseline: Record<string, string> | undefined,
): Record<string, Record<string, string>> {
    if (!baseline) return {}
    const out: Record<string, Record<string, string>> = {}
    for (const token of tokens) {
        out[token.base] = diffAgainstBaseline(probed[token.base], baseline)
    }
    return out
}

/**
 * The classes worth probing for one element: its own tokens, plus the
 * sentinels, plus the baseline.
 *
 * Deduped, because a repeated class costs a probe element and a style read for
 * no new information.
 */
export function probeListFor(tokens: readonly ClassToken[]): string[] {
    const set = new Set<string>([BASELINE_PROBE])
    for (const s of TAILWIND_SENTINELS) set.add(s.className)
    for (const t of tokens) set.add(t.base)
    return [...set]
}
