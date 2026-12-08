/**
 * Which design-system rows a person may pick.
 *
 * Not every `designSystems` row is a design system someone should be able to
 * choose. Some exist to back machinery:
 *
 * - **PR-review ephemerals** (`prReviewRunId`) — one PR's build, reaped when the
 *   parent run goes terminal.
 * - **Component-editing previews** (`previewOfDesignSystemId`, issue #164) —
 *   a workspace's pending component edits, built from the tree the pull request
 *   would carry. Resolvable so the canvas can render against one, but not
 *   something you start a project on.
 *
 * Both must stay visible to `listForWorkspace`, because the editor resolves a
 * project's active design system out of that list. Hiding them server-side was
 * the v1 mistake recorded in `convex/designSystems.ts`. So the filtering is the
 * client's job, and it was being done as an inline
 * `prReviewRunId === undefined` at five separate call sites.
 *
 * That pattern does not survive a third kind. Adding previews meant finding all
 * five, and a missed call site fails silently: it does not error, it just offers
 * people an internal row. One predicate instead. Add a new non-canonical kind
 * here and every picker inherits it.
 *
 * Deliberately not keyed on `isEphemeral`. Despite the name, that flag exists to
 * give the PR-review sweep a cheap index range, not to mark a row unpickable.
 * Preview rows carry it too, but they are long-lived, so the sweep skips them on
 * purpose.
 */
export interface DesignSystemVisibilityFields {
    prReviewRunId?: string;
    previewOfDesignSystemId?: string;
}

/** True when this row is a design system a person can choose. */
export function isSelectableDesignSystem(row: DesignSystemVisibilityFields): boolean {
    return row.prReviewRunId === undefined && row.previewOfDesignSystemId === undefined;
}
