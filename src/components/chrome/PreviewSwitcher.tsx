import React from 'react';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { SegmentedControl } from '../../ui/SegmentedControl/SegmentedControl';
import { Stack } from '../../ui/Stack/Stack';
import { Text } from '../../ui/Text/Text';

/**
 * Live ⇄ Preview switcher (issue #164, decision 6).
 *
 * Lives in the Details card's Design System section, next to the design system
 * it switches, rather than in the status toolbar. Which view you are rendering
 * against is a property of the design system, so it reads where the design system
 * is named, alongside the theme-mode toggle that behaves the same way.
 *
 * Shown only when the active project's design system has a preview row, meaning
 * somebody in this workspace has pending component edits and has built them.
 * Absent otherwise, so the editor gains no chrome for a feature most projects
 * never touch.
 *
 * Selecting Preview changes how you are looking rather than putting the project
 * into a state: it writes a session-scoped override above `selectedAdapterId` and
 * never touches `project.designSystemId`, so it cannot leak to other viewers,
 * cannot survive a reload, and cannot leave a Handoff pointed at a design-system
 * state that does not exist in the repo.
 */
export const PreviewSwitcher: React.FC = () => {
    const { adapters, selectedAdapterId, setPreviewAdapterId, isPreviewing } = useDesignSystem();

    // The preview row belonging to whatever we are currently resolving against.
    // Compared against `selectedAdapterId` rather than the effective id;
    // otherwise the switcher would look for a preview of the preview once
    // engaged.
    const preview = React.useMemo(
        () =>
            adapters.find(
                (a) => a.previewOfDesignSystemId && a.previewOfDesignSystemId === selectedAdapterId,
            ),
        [adapters, selectedAdapterId],
    );

    if (!preview) return null;

    return (
        <Stack gap={1} align="start">
            <SegmentedControl
                label="Design system view"
                value={isPreviewing ? 'preview' : 'live'}
                onChange={(v) => setPreviewAdapterId(v === 'preview' ? preview.id : null)}
                options={[
                    { value: 'live', label: 'Live' },
                    {
                        value: 'preview',
                        label: (
                            <span title="Built from your pending component edits, checked against your repo">
                                Preview
                            </span>
                        ),
                    },
                ]}
            />
            {isPreviewing && (
                // States what the preview is rather than hedging: the change,
                // compiled, after the repo's own checks passed on it (decision
                // 1). Read-only is stated so the designer does not discover it
                // by clicking something that does nothing.
                <Text size="2xs" tone="tertiary" lineHeight="tight">
                    {preview.previewCoveredComponents?.length
                        ? `Pending edits to ${preview.previewCoveredComponents.join(', ')}, checked against your repo. Read-only.`
                        : 'Pending component edits, checked against your repo. Read-only.'}
                </Text>
            )}
        </Stack>
    );
};

export default PreviewSwitcher;
