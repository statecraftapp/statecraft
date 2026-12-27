/**
 * Writes CSS-property edits back into a `className` string as Tailwind utility classes.
 *
 * Untouched tokens (variants, DS classes, unknown tokens) stay byte-for-byte in place.
 * Replacement classes are chosen from caller-measured `resolved` candidates rather than
 * a static table, so the written class is verified against the active design system.
 * Returns `null` (caller falls back to inline style) if no candidate matches or if
 * expanding a shorthand cannot resolve every residual side atomically.
 */

import { normalizeCssLength, parseClassName, type ClassToken } from './classStyles'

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
     * Measured candidates for the edited properties, most-specific-first (the
     * order {@link candidatesForStyleKey} returns).
     */
    resolved: readonly ResolvedCandidate[]
    /**
     * What each class currently on the element was measured to set. Used to
     * find which token holds the property being edited, and to notice when
     * that token sets more than the one property.
     */
    current: Record<string, Record<string, string>>
    /** Root font-size in px used for `rem` → `px` normalization (default 16). */
    rootFontSizePx?: number
}

interface SpacingGroup {
    top: string
    right: string
    bottom: string
    left: string
    all: readonly [string, string, string, string]
}

const SPACING_GROUPS: readonly SpacingGroup[] = [
    {
        top: 'paddingTop',
        right: 'paddingRight',
        bottom: 'paddingBottom',
        left: 'paddingLeft',
        all: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
    },
    {
        top: 'marginTop',
        right: 'marginRight',
        bottom: 'marginBottom',
        left: 'marginLeft',
        all: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'],
    },
]

const SPACING_KEY_TO_GROUP = new Map<string, SpacingGroup>()
for (const group of SPACING_GROUPS) {
    for (const key of group.all) {
        SPACING_KEY_TO_GROUP.set(key, group)
    }
}

/** Rebuild a class string from tokens, preserving original order. */
function serialize(tokens: ClassToken[]): string {
    return [...tokens]
        .sort((a, b) => a.index - b.index)
        .map((t) => t.raw)
        .join(' ')
}

function normVal(value: string, rootFontSizePx: number): string {
    return normalizeCssLength(value, rootFontSizePx)
}

/**
 * Find a candidate whose `sets` declares *exact* `requiredKeys` all equal to
 * `wantedValue` (normalized), and sets no other properties.
 */
function findExactCandidate(
    resolved: readonly ResolvedCandidate[],
    requiredKeys: readonly string[],
    wantedValue: string,
    rootFontSizePx: number,
): ResolvedCandidate | undefined {
    const target = normVal(wantedValue, rootFontSizePx)
    return resolved.find((c) => {
        const keys = Object.keys(c.sets)
        if (keys.length !== requiredKeys.length) return false
        for (const k of requiredKeys) {
            const v = c.sets[k]
            if (v === undefined) return false
            if (normVal(v, rootFontSizePx) !== target) return false
        }
        return true
    })
}

/**
 * Resolve a desired 4-side spacing map into the most compact set of verified
 * Tailwind utility classes (`p-*`, `px-*`/`py-*`, or `pt-*`/`pr-*`/`pb-*`/`pl-*`).
 *
 * Returns `null` atomically if ANY side cannot be resolved to a candidate in
 * `resolved`, so a shorthand like `p-4` is never half-expanded.
 */
function resolveSpacingClasses(
    group: SpacingGroup,
    sides: Partial<Record<string, string>>,
    resolved: readonly ResolvedCandidate[],
    rootFontSizePx: number,
): string[] | null {
    const t = sides[group.top]
    const r = sides[group.right]
    const b = sides[group.bottom]
    const l = sides[group.left]

    const presentKeys = group.all.filter((k) => sides[k] !== undefined)
    if (presentKeys.length === 0) return []

    // 1. All 4 sides equal → try single 4-side shorthand (`p-*` / `m-*`).
    if (t !== undefined && r !== undefined && b !== undefined && l !== undefined && t === r && r === b && b === l) {
        const allMatch = findExactCandidate(resolved, group.all, t, rootFontSizePx)
        if (allMatch) return [allMatch.className]
    }

    const classes: string[] = []
    let handledHorizontal = false
    let handledVertical = false

    // 2. Horizontal axis (`px-*` / `mx-*`) when left === right.
    if (l !== undefined && r !== undefined && l === r) {
        const xMatch = findExactCandidate(resolved, [group.left, group.right], l, rootFontSizePx)
        if (xMatch) {
            classes.push(xMatch.className)
            handledHorizontal = true
        }
    }

    // 3. Vertical axis (`py-*` / `my-*`) when top === bottom.
    if (t !== undefined && b !== undefined && t === b) {
        const yMatch = findExactCandidate(resolved, [group.top, group.bottom], t, rootFontSizePx)
        if (yMatch) {
            classes.push(yMatch.className)
            handledVertical = true
        }
    }

    // 4. Remaining individual sides (`pt-*`, `pr-*`, `pb-*`, `pl-*`).
    // Every remaining side MUST resolve or we abort atomically.
    const remaining: Array<[string, string | undefined]> = [
        [group.top, handledVertical ? undefined : t],
        [group.right, handledHorizontal ? undefined : r],
        [group.bottom, handledVertical ? undefined : b],
        [group.left, handledHorizontal ? undefined : l],
    ]
    for (const [key, val] of remaining) {
        if (val === undefined) continue
        const sideMatch = findExactCandidate(resolved, [key], val, rootFontSizePx)
        if (!sideMatch) return null
        classes.push(sideMatch.className)
    }

    return classes
}

/**
 * Apply a batch of property edits atomically to a class list.
 *
 * - Collapses padding/margin sides into `p-*`/`px-*`/`py-*` (and `m-*`/`mx-*`/`my-*`)
 *   whenever matching verified candidates exist.
 * - Expands existing shorthands (e.g. `p-4` + `paddingTop: 24px` → `px-4 pt-6 pb-4`)
 *   atomically, aborting with `null` if any residual side fails to resolve.
 * - Normalizes `rem` → `px` and `0` → `0px` before matching candidates.
 *
 * Returns the updated class string, or `null` when the caller should fall back
 * to inline styles.
 */
export function applyUtilityEdits(
    edits: readonly UtilityEdit[],
    ctx: ApplyContext,
): string | null {
    if (edits.length === 0) return ctx.className
    const rootFontSizePx = ctx.rootFontSizePx ?? 16

    const parsed = parseClassName(ctx.className)
    let baseTokens = [...parsed.base]
    const passthroughTokens = [...parsed.passthrough]
    // Clone current map so sequential non-spacing edits see updated tokens.
    const currentMap: Record<string, Record<string, string>> = { ...ctx.current }

    // Partition edits into spacing groups vs. individual properties.
    const touchedGroups = new Map<SpacingGroup, UtilityEdit[]>()
    const otherEdits: UtilityEdit[] = []

    for (const edit of edits) {
        const group = SPACING_KEY_TO_GROUP.get(edit.styleKey)
        if (group) {
            const list = touchedGroups.get(group)
            if (list) list.push(edit)
            else touchedGroups.set(group, [edit])
        } else {
            otherEdits.push(edit)
        }
    }

    // 1. Apply spacing group edits with shorthand collapse & atomic expansion.
    for (const [group, groupEdits] of touchedGroups.entries()) {
        const groupKeySet = new Set<string>(group.all)
        const existingGroupTokens = baseTokens.filter((t) => {
            const sets = currentMap[t.base]
            if (!sets) return false
            return Object.keys(sets).some((k) => groupKeySet.has(k))
        })

        // If any existing token also controls a property outside this spacing group
        // (e.g. a custom DS utility class), refuse to touch it.
        for (const t of existingGroupTokens) {
            const sets = currentMap[t.base] ?? {}
            if (Object.keys(sets).some((k) => !groupKeySet.has(k))) {
                return null
            }
        }

        // Compute current declared 4-side values from existing spacing tokens (later tokens win).
        const desiredSides: Partial<Record<string, string>> = {}
        for (const t of existingGroupTokens) {
            const sets = currentMap[t.base] ?? {}
            for (const key of group.all) {
                if (sets[key] !== undefined) {
                    desiredSides[key] = normVal(sets[key], rootFontSizePx)
                }
            }
        }

        // Apply incoming edits for this group.
        for (const edit of groupEdits) {
            if (edit.value === null || edit.value.trim() === '') {
                delete desiredSides[edit.styleKey]
            } else {
                desiredSides[edit.styleKey] = normVal(edit.value, rootFontSizePx)
            }
        }

        // Resolve desired 4-side map atomically; bail out completely if any side fails.
        const nextClasses = resolveSpacingClasses(group, desiredSides, ctx.resolved, rootFontSizePx)
        if (nextClasses === null) return null

        // Determine splice position: replace first existing group token's position, or append.
        const existingSet = new Set(existingGroupTokens)
        const insertIndex =
            existingGroupTokens.length > 0
                ? Math.min(...existingGroupTokens.map((t) => t.index))
                : [...baseTokens, ...passthroughTokens].reduce((m, t) => Math.max(m, t.index), -1) + 1

        // Remove old group tokens and shift indices if needed to preserve stable ordering.
        const remainingBase = baseTokens.filter((t) => !existingSet.has(t))
        const newTokens: ClassToken[] = nextClasses.map((cls, i) => ({
            raw: cls,
            base: cls,
            variants: [],
            // Fractional sub-indices keep multiple expanded tokens right at the old slot.
            index: insertIndex + i * 0.001,
        }))
        baseTokens = [...remainingBase, ...newTokens]
    }

    // 2. Apply non-spacing edits individually.
    for (const edit of otherEdits) {
        const holders = baseTokens.filter(
            (t) => currentMap[t.base]?.[edit.styleKey] !== undefined,
        )

        for (const holder of holders) {
            const alsoSets = Object.keys(currentMap[holder.base] ?? {}).filter(
                (k) => k !== edit.styleKey,
            )
            if (alsoSets.length > 0) return null
        }

        const holderSet = new Set(holders)
        const lastHolder = holders.length > 0 ? holders[holders.length - 1] : null

        if (edit.value === null || edit.value.trim() === '') {
            if (holderSet.size > 0) {
                baseTokens = baseTokens.filter((t) => !holderSet.has(t))
            }
            continue
        }

        const wanted = normVal(edit.value, rootFontSizePx)
        const match = ctx.resolved.find((c) => {
            const v = c.sets[edit.styleKey]
            return v !== undefined && normVal(v, rootFontSizePx) === wanted
        })
        if (!match) return null

        currentMap[match.className] = match.sets

        if (lastHolder) {
            baseTokens = baseTokens
                .filter((t) => !holderSet.has(t) || t === lastHolder)
                .map((t) =>
                    t === lastHolder ? { ...t, raw: match.className, base: match.className } : t,
                )
        } else {
            const maxIndex = [...baseTokens, ...passthroughTokens].reduce(
                (m, t) => Math.max(m, t.index),
                -1,
            )
            baseTokens = [
                ...baseTokens,
                {
                    raw: match.className,
                    base: match.className,
                    variants: [],
                    index: Math.floor(maxIndex) + 1,
                },
            ]
        }
    }

    return serialize([...baseTokens, ...passthroughTokens])
}

/**
 * Apply one property edit to a class list.
 *
 * Returns the new class string, or `null` when the caller should fall back to
 * an inline style. `null` is a normal outcome, not an error.
 */
export function applyUtilityEdit(edit: UtilityEdit, ctx: ApplyContext): string | null {
    return applyUtilityEdits([edit], ctx)
}
