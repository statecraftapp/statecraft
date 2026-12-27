/**
 * Which utility classes could set a given CSS property.
 *
 * This is the candidate half of writing a class. It deliberately carries no
 * values: it says "if you want to change `paddingLeft`, these are the classes
 * worth measuring", and {@link ./classStyles} measures them in the frame to
 * find out what they actually do. Keeping values out stops this file from going
 * stale against a design system's customised theme or a new Tailwind release.
 * For the same reason there is no utility→CSS table anywhere else in this
 * directory.
 *
 * Candidates are generated from the shared utility surface
 * (`utilitySurface.json`), which is also what the daemon safelists into every
 * Tailwind build. Because both read the same file, the panel can only offer a
 * class the build guaranteed to emit, so the inspector cannot write a class
 * that has no CSS.
 */

import surface from './utilitySurface.json'

interface Expansion {
    id: string
    prefixes: string[]
    scale?: string
    values?: string[]
    extraValues?: string[]
    negatable?: boolean
}

const SCALES = surface.scales as Record<string, string[]>
const EXPANSIONS = surface.expansions as Expansion[]
const LITERALS = surface.literals as string[]

/** Expand one entry of the surface into concrete class names. */
function expand(exp: Expansion): string[] {
    const values = [
        ...(exp.scale ? SCALES[exp.scale] ?? [] : exp.values ?? []),
        ...(exp.extraValues ?? []),
    ]
    const out: string[] = []
    for (const prefix of exp.prefixes) {
        for (const value of values) {
            out.push(`${prefix}-${value}`)
            if (exp.negatable && value !== 'auto') out.push(`-${prefix}-${value}`)
        }
    }
    return out
}

/**
 * styleKey → the surface expansion ids and class-name prefixes that can set it.
 *
 * Prefix lists are narrow on purpose. `paddingLeft` lists `pl`, `px` and `p`
 * because all three genuinely set it, and the panel needs to recognise an
 * existing `px-8` as the thing holding that property. `pl` comes first so a new
 * declaration writes the most specific class rather than silently changing
 * three sides.
 */
const SLOT_PREFIXES: Record<string, string[]> = {
    padding: ['p'],
    paddingTop: ['pt', 'py', 'p'],
    paddingRight: ['pr', 'px', 'p'],
    paddingBottom: ['pb', 'py', 'p'],
    paddingLeft: ['pl', 'px', 'p'],
    margin: ['m'],
    marginTop: ['mt', 'my', 'm'],
    marginRight: ['mr', 'mx', 'm'],
    marginBottom: ['mb', 'my', 'm'],
    marginLeft: ['ml', 'mx', 'm'],
    gap: ['gap'],
    width: ['w', 'size'],
    height: ['h', 'size'],
    minWidth: ['min-w'],
    minHeight: ['min-h'],
    maxWidth: ['max-w'],
    maxHeight: ['max-h'],
    fontSize: ['text'],
    fontWeight: ['font'],
    fontFamily: ['font'],
    lineHeight: ['leading'],
    letterSpacing: ['tracking'],
    color: ['text'],
    backgroundColor: ['bg'],
    borderRadius: ['rounded'],
    borderWidth: ['border'],
    borderColor: ['border'],
    boxShadow: ['shadow'],
    opacity: ['opacity'],
    zIndex: ['z'],
    flexShrink: ['shrink'],
    flexGrow: ['grow'],
    gridTemplateColumns: ['grid-cols'],
    gridColumn: ['col-span'],
    order: ['order'],
}

/**
 * Literal (value-less) utilities grouped by the property they set. These are
 * the ones with no numeric scale behind them. They are a closed, stable set in
 * Tailwind, so listing the names costs nothing to maintain.
 */
const LITERAL_SLOTS: Record<string, string[]> = {
    display: [
        'block', 'inline-block', 'inline', 'flex', 'inline-flex', 'grid',
        'inline-grid', 'contents', 'hidden', 'table',
    ],
    flexDirection: ['flex-row', 'flex-row-reverse', 'flex-col', 'flex-col-reverse'],
    flexWrap: ['flex-wrap', 'flex-wrap-reverse', 'flex-nowrap'],
    flex: ['flex-1', 'flex-auto', 'flex-initial', 'flex-none'],
    justifyContent: [
        'justify-start', 'justify-end', 'justify-center', 'justify-between',
        'justify-around', 'justify-evenly', 'justify-stretch',
    ],
    alignItems: ['items-start', 'items-end', 'items-center', 'items-baseline', 'items-stretch'],
    alignContent: [
        'content-start', 'content-end', 'content-center', 'content-between',
        'content-around', 'content-evenly', 'content-stretch',
    ],
    textAlign: ['text-left', 'text-center', 'text-right', 'text-justify', 'text-start', 'text-end'],
    textTransform: ['uppercase', 'lowercase', 'capitalize', 'normal-case'],
    textDecorationLine: ['underline', 'overline', 'line-through', 'no-underline'],
    cursor: [
        'cursor-auto', 'cursor-default', 'cursor-pointer', 'cursor-text',
        'cursor-move', 'cursor-not-allowed', 'cursor-grab', 'cursor-wait',
    ],
    position: ['static', 'relative', 'absolute', 'fixed', 'sticky'],
}

/** All class names in the surface, expanded once. */
export const ALL_CLASSES: readonly string[] = (() => {
    const out = new Set<string>()
    for (const exp of EXPANSIONS) for (const c of expand(exp)) out.add(c)
    for (const lit of LITERALS) out.add(lit)
    return [...out]
})()

const byPrefix = new Map<string, string[]>()
for (const cls of ALL_CLASSES) {
    // `pt-8` → prefix `pt`; `-mt-4` → prefix `-mt`. Split on the last dash so
    // multi-segment prefixes (`min-w`, `grid-cols`, `max-w`) group correctly.
    const cut = cls.lastIndexOf('-')
    if (cut <= 0) continue
    const prefix = cls.slice(0, cut)
    const list = byPrefix.get(prefix)
    if (list) list.push(cls)
    else byPrefix.set(prefix, [cls])
}

/**
 * Classes worth probing to find one that sets `styleKey` to a wanted value.
 *
 * Ordered most-specific-first, so a caller that takes the first match writes
 * `pl-6` rather than `p-6` when only the left side was edited.
 */
export function candidatesForStyleKey(styleKey: string): string[] {
    const literal = LITERAL_SLOTS[styleKey]
    if (literal) return literal
    const prefixes = SLOT_PREFIXES[styleKey]
    if (!prefixes) return []
    const out: string[] = []
    for (const prefix of prefixes) {
        out.push(...(byPrefix.get(prefix) ?? []))
        // Negated utilities bucket under their own prefix, because `-mt-4`
        // splits to `-mt` rather than `mt`. Without this a negative margin is
        // never offered, and pulling an element up isn't expressible.
        out.push(...(byPrefix.get(`-${prefix}`) ?? []))
    }
    return out
}

const PADDING_SIDES = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] as const
const MARGIN_SIDES = ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'] as const

/**
 * Deduplicated union of candidate classes for a batch of style keys.
 * When any padding or margin side is included, all 4 sides of that group are
 * probed together so shorthand expansion (`p-4` → `px-4 pt-6 pb-4`) and
 * collapsing (`pl-4 pr-4` → `px-4`) resolve in a single `probeFrame` call.
 */
export function candidatesForStyleKeys(styleKeys: readonly string[]): string[] {
    const expandedKeys = new Set<string>(styleKeys)
    for (const key of styleKeys) {
        if ((PADDING_SIDES as readonly string[]).includes(key) || key === 'padding') {
            for (const side of PADDING_SIDES) expandedKeys.add(side)
        }
        if ((MARGIN_SIDES as readonly string[]).includes(key) || key === 'margin') {
            for (const side of MARGIN_SIDES) expandedKeys.add(side)
        }
    }
    const out = new Set<string>()
    for (const key of expandedKeys) {
        for (const cls of candidatesForStyleKey(key)) out.add(cls)
    }
    return [...out]
}

/** True when the panel can express this property as a utility class at all. */
export function isWritableAsClass(styleKey: string): boolean {
    return candidatesForStyleKey(styleKey).length > 0
}
