/**
 * Writes a CSS-property edit back into a `className` string as a Tailwind utility class.
 *
 * Untouched tokens (variants, DS classes, unknown tokens) stay byte-for-byte in place.
 * Replacement classes are chosen from caller-measured `resolved` candidates rather than
 * a static table, so the written class is verified against the active design system.
 * Returns `null` (caller falls back to inline style) if no candidate matches or the
 * existing token also sets other properties.
 */

import { parseClassName, type ClassToken } from './classStyles'

export interface ResolvedCandidate {
    className: string
    /** What this class was measured to set, as `styleKey → value`. */
    sets: Record<string, string>
}

export interface UtilityEdit {
    styleKey: string
    /** The wanted computed value, or null to remove the declaration. */
    value: string | null
}

export interface ApplyContext {
    /** Current class list, verbatim. */
    className: string
    /**
     * Measured candidates for this edit's property, most-specific-first (the
     * order {@link candidatesForStyleKey} returns).
     */
    resolved: readonly ResolvedCandidate[]
    /**
     * What each class currently on the element was measured to set. Used to
     * find which token holds the property being edited, and to notice when
     * that token sets more than the one property.
     */
    current: Record<string, Record<string, string>>
}

/** Rebuild a class string from tokens, preserving original order. */
function serialize(tokens: ClassToken[]): string {
    return [...tokens]
        .sort((a, b) => a.index - b.index)
        .map((t) => t.raw)
        .join(' ')
}

/**
 * Apply one property edit to a class list.
 *
 * Returns the new class string, or `null` when the caller should fall back to
 * an inline style. `null` is a normal outcome, not an error.
 */
export function applyUtilityEdit(edit: UtilityEdit, ctx: ApplyContext): string | null {
    const parsed = parseClassName(ctx.className)
    const tokens = [...parsed.base, ...parsed.passthrough]

    // Which base token currently declares this property? Variant tokens are
    // never candidates, since they apply in a state the panel isn't showing.
    const holder = parsed.base.find(
        (t) => ctx.current[t.base]?.[edit.styleKey] !== undefined,
    )

    // A token that sets more than the property being edited (px-8 setting both
    // padding sides, size-8 setting width and height) can't be replaced without
    // deciding what happens to the rest. Decline rather than guess.
    if (holder) {
        const alsoSets = Object.keys(ctx.current[holder.base] ?? {}).filter(
            (k) => k !== edit.styleKey,
        )
        if (alsoSets.length > 0) return null
    }

    if (edit.value === null || edit.value === '') {
        if (!holder) return ctx.className
        return serialize(tokens.filter((t) => t !== holder))
    }

    const match = ctx.resolved.find((c) => c.sets[edit.styleKey] === edit.value)
    if (!match) return null

    if (holder) {
        // Replace in place: the token keeps its position, so the class list
        // reads the way the author left it.
        const next = tokens.map((t) =>
            t === holder ? { ...t, raw: match.className, base: match.className } : t,
        )
        return serialize(next)
    }

    // Nothing held it, so append. Appending rather than inserting keeps the
    // author's existing ordering untouched.
    const maxIndex = tokens.reduce((m, t) => Math.max(m, t.index), -1)
    return serialize([
        ...tokens,
        { raw: match.className, base: match.className, variants: [], index: maxIndex + 1 },
    ])
}
