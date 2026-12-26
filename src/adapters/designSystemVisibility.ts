/**
 * Client-side visibility predicates for design-system pickers.
 *
 * Non-selectable rows (`prReviewRunId` ephemerals and `previewOfDesignSystemId`
 * previews) stay in `listForWorkspace` so the editor can resolve active design
 * systems, so pickers filter them here via `isSelectableDesignSystem`.
 *
 * Not keyed on `isEphemeral`: that flag scopes the PR-review sweep index range,
 * whereas preview rows are long-lived.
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
