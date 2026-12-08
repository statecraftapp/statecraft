import React, { useMemo, useState } from 'react';
import { useProject } from '../../store/ProjectContext';
import {
    getPidsInCode,
    getElementInfo,
    getElementIdForPid,
} from '../../utils/astUtils';
import {
    getPidsInCode as vueGetPidsInCode,
    getElementInfo as vueGetElementInfo,
    getElementIdForPid as vueGetElementIdForPid,
} from '../../utils/vueAstUtils';
import type { Comment } from '../../types';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { Button, Eyebrow, Kbd, Row, Stack, Text } from '../../ui';
import { CommentCard } from '../../ui/Chat/Comment';

// The unresolved root-comment count, used by the dock's Comments badge.
export function useUnresolvedCommentCount(): number {
    const { projects, activeProjectId } = useProject();
    const project = projects.find((p) => p.id === activeProjectId);
    return useMemo(() => {
        if (!project) return 0;
        return (project.comments || []).filter(
            (c) => !c.resolved && !c.parentId && c.targetType === 'element',
        ).length;
    }, [project]);
}

// The Comments list — element-scoped notes split into active (element still
// present) and orphaned (element removed). Extracted from the old RightPanel so
// it can live in a floating dock window. Clicking a card pans the canvas to the
// frame and highlights the element (via the centerOnFrame bridge callback).
export const CommentsPanel: React.FC<{ centerOnFrame?: (frameId: string, targetScale?: number) => void }> = ({ centerOnFrame }) => {
    const { projects, activeProjectId, setActiveStateId, resolveComment, setFocusedCommentTarget } = useProject();
    const project = projects.find(p => p.id === activeProjectId);
    const [confirmingResolve, setConfirmingResolve] = useState<string | null>(null);

    const { active, orphaned } = useMemo(() => {
        if (!project) return { active: [] as Comment[], orphaned: [] as Comment[] };
        const roots = (project.comments || []).filter(
            c => !c.resolved && !c.parentId && c.targetType === 'element' && c.targetId
        );
        if (roots.length === 0) return { active: [] as Comment[], orphaned: [] as Comment[] };
        const isVue = (project.framework ?? 'react') === 'vue';
        const pidsFn = isVue ? vueGetPidsInCode : getPidsInCode;
        // Pid universe spans every frame that can hold commentable elements.
        // Every canvas object is a state now, so iterate `states`. A comment
        // whose targetId is still live in that set is "active"; otherwise
        // "orphaned."
        const pidsPerFrame = new Map<string, Set<string>>();
        for (const s of project.states) {
            pidsPerFrame.set(s.id, s.code ? pidsFn(s.code) : new Set());
        }
        const allLive = new Set<string>();
        for (const set of pidsPerFrame.values()) for (const pid of set) allLive.add(pid);
        const active: Comment[] = [];
        const orphaned: Comment[] = [];
        for (const c of roots) {
            if (c.targetId && allLive.has(c.targetId)) active.push(c);
            else orphaned.push(c);
        }
        return { active, orphaned };
    }, [project]);

    if (!project) return <Stack grow />;

    const totalReplies = (commentId: string) =>
        (project.comments || []).filter(c => c.parentId === commentId && !c.resolved).length;

    // Resolve a comment's frame. Every canvas object is a state now, so look
    // it up in `states`. Returns a minimal shape (id + code + display name)
    // usable for label lookup and the card's frame-name badge.
    const resolveFrame = (id: string | undefined):
        | { id: string; code: string; name: string }
        | null => {
        if (!id) return null;
        const state = project.states.find(s => s.id === id);
        if (state) return { id: state.id, code: state.code ?? '', name: state.name };
        return null;
    };

    const elementLabel = (c: Comment): string => {
        if (!c.stateId || !c.targetId) return '';
        const frame = resolveFrame(c.stateId);
        if (!frame?.code) return '';
        const isVue = (project?.framework ?? 'react') === 'vue';
        const idForPidFn = isVue ? vueGetElementIdForPid : getElementIdForPid;
        const infoFn = isVue ? vueGetElementInfo : getElementInfo;
        const elId = idForPidFn(frame.code, c.targetId, frame.id);
        if (!elId) return '';
        return infoFn(frame.code, elId, frame.id)?.name || '';
    };

    const renderCard = (c: Comment, isOrphaned: boolean) => {
        const state = resolveFrame(c.stateId);
        const elName = isOrphaned ? '' : elementLabel(c);
        const replies = totalReplies(c.id);
        const isConfirming = confirmingResolve === c.id;
        return (
            <CommentCard
                key={c.id}
                tone={isOrphaned ? 'warning' : 'accent'}
                onClick={isOrphaned ? undefined : () => {
                    if (!c.stateId) return;
                    setActiveStateId(c.stateId);
                    centerOnFrame?.(c.stateId, 1);
                    if (c.targetId) {
                        setFocusedCommentTarget({ stateId: c.stateId, targetId: c.targetId });
                    }
                }}
            >
                <Stack gap={0.5}>
                    {/* Local mode has one user, so every comment is theirs. */}
                    {!runtimeConfig().localMode && (
                        <Text as="div" size="xs" weight="semibold" truncate>{c.author}</Text>
                    )}
                    {state && !isOrphaned && (
                        <Text as="div" size="2xs" tone="secondary" truncate>
                            {state.name}{elName && ` · <${elName}>`}
                        </Text>
                    )}
                    {isOrphaned && (
                        <Text size="2xs" tone="warning">element removed</Text>
                    )}
                    {/* Written while previewing pending component edits (issue
                        #164, decision 6). A quiet label, not a badge: the point
                        is only that a reader weeks later — by which time the
                        preview is long gone — isn't misled into taking this as
                        feedback on the shipped design. */}
                    {c.previewComponents && c.previewComponents.length > 0 && (
                        <Text
                            as="div"
                            size="2xs"
                            tone="tertiary"
                            truncate
                            title={`Written while previewing pending edits to ${c.previewComponents.join(', ')}`}
                        >
                            on a preview of {c.previewComponents.join(', ')}
                        </Text>
                    )}
                </Stack>
                <Text as="p" size="sm" clamp={3}>
                    {c.text}
                </Text>
                <Row justify="between" gap={2}>
                    <Text size="2xs" tone="secondary">
                        {replies > 0 ? `${replies} ${replies === 1 ? 'reply' : 'replies'}` : ''}
                    </Text>
                    {isConfirming ? (
                        <Row gap={1.5}>
                            <Text size="2xs" tone="secondary">Resolve?</Text>
                            <Button
                                variant="link"
                                size="sm"
                                onClick={e => {
                                    e.stopPropagation();
                                    resolveComment(c.id);
                                    setConfirmingResolve(null);
                                }}
                            >
                                Yes
                            </Button>
                            <Button
                                variant="link"
                                size="sm"
                                onClick={e => { e.stopPropagation(); setConfirmingResolve(null); }}
                            >
                                Cancel
                            </Button>
                        </Row>
                    ) : (
                        <Button
                            variant="link"
                            size="sm"
                            onClick={e => { e.stopPropagation(); setConfirmingResolve(c.id); }}
                        >
                            Resolve
                        </Button>
                    )}
                </Row>
            </CommentCard>
        );
    };

    if (active.length === 0 && orphaned.length === 0) {
        return (
            <Stack padding={4}>
                <Text size="sm" tone="secondary">
                    No comments yet. Press <Kbd>C</Kbd> or click the Comment button and pick an element to leave a note.
                </Text>
            </Stack>
        );
    }

    return (
        <Stack padding={3} gap={3} scroll>
            {active.length > 0 && (
                <Stack gap={1.5}>
                    {active.map(c => renderCard(c, false))}
                </Stack>
            )}
            {orphaned.length > 0 && (
                <Stack gap={1.5}>
                    <Stack paddingY={0.5}>
                        <Eyebrow>Orphaned ({orphaned.length})</Eyebrow>
                    </Stack>
                    {orphaned.map(c => renderCard(c, true))}
                </Stack>
            )}
        </Stack>
    );
};
