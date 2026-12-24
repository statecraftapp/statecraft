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
 * the v1 mistake recorded in `backend/designSystems.ts`. So the filtering is the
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

/**
 * True for a PR-review preview row that has not published a bundle. Nothing
 * can render against it, and no project uses it yet, so the editor does not
 * try to load it. Loading it would fail with "hasn't been published yet" on
 * every project page. Once it publishes, its `updatedAt` changes and the
 * editor loads it.
 */
export function isUnpublishedPreview(row: { prReviewRunId?: string; publishedBundle?: unknown }): boolean {
    return row.prReviewRunId !== undefined && row.publishedBundle == null;
}

/**
 * The design systems the new-project window offers, oldest first.
 *
 * It lists every design system a person can choose in the workspace, except
 * the one the project already uses. Copies of former built-in design systems
 * are listed too. They are ordinary rows that New project can already use.
 */
export function newProjectDesignSystemChoices<
    T extends DesignSystemVisibilityFields & { id: string; createdAt?: number },
>(rows: readonly T[], currentId: string): T[] {
    return rows
        .filter((row) => isSelectableDesignSystem(row) && row.id !== currentId)
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}
