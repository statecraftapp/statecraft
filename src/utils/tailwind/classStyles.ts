/**
 * Reads Tailwind utility classes into the Properties inspector's CSS model by
 * probing a throwaway element per candidate class inside the state frame
 * ({@link ../../bridge/useFrameStyleBridge}) and diffing computed styles against
 * an unclassed baseline element.
 *
 * Limitation: classes that set a property to its baseline value (e.g. `p-0`,
 * `flex-row`) diff as unchanged and read as not declared.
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
    /** Plain, unprefixed tokens the panel can read and edit. */
    base: ClassToken[]
    /**
     * Variant-prefixed tokens (`md:gap-8`, `hover:bg-accent`) left untouched
     * and preserved verbatim on write.
     */
    passthrough: ClassToken[]
}

/**
 * Splits a class string into plain and variant-prefixed tokens.
 * Variants are detected by `:` outside brackets/parens so arbitrary values
 * containing colons (`bg-[url(https://…)]`) are not split.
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
 * Probe classes used to detect whether a frame is styled with Tailwind by
 * checking computed behavior instead of class-name regexes (which false-positive
 * on hand-written classes like `.text-muted`).
 */
export const TAILWIND_SENTINELS: ReadonlyArray<{ className: string; cssName: string; expect: string }> = [
    { className: 'items-center', cssName: 'align-items', expect: 'center' },
    { className: 'justify-between', cssName: 'justify-content', expect: 'space-between' },
    { className: 'flex-col', cssName: 'flex-direction', expect: 'column' },
]

/** The baseline probe: an element with no classes, to diff every other against. */
export const BASELINE_PROBE = ''

/**
 * Returns true when at least 2 of 3 sentinels match their expected computed
 * values, tolerating a single overridden/omitted utility while avoiding
 * false positives from one coincidental class name.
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
 * Maps probed class measurements to `styleKey -> ClassStyleEntry` for the panel.
 * Later tokens win on conflicts, approximating Tailwind's layer order; the row
 * still displays the element's actual computed value.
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
            if (value === baseline[cssName]) continue
            const styleKey = DECLARED_CSS_NAME_TO_STYLE_KEY[cssName]
            if (!styleKey) continue
            out[styleKey] = { value, className: token.base }
        }
    }
    return out
}

/**
 * Returns the `styleKey -> value` properties where `measured` differs from
 * `baseline`. Used by the write path to check whether a class controls other
 * properties besides the one being edited.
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

/** Deduplicated list of classes to probe: baseline, sentinels, and element tokens. */
export function probeListFor(tokens: readonly ClassToken[]): string[] {
    const set = new Set<string>([BASELINE_PROBE])
    for (const s of TAILWIND_SENTINELS) set.add(s.className)
    for (const t of tokens) set.add(t.base)
    return [...set]
}
