import React, { useMemo, useState } from "react";
import { useProject } from "../store/ProjectContext";
import { useDesignSystem } from "../store/DesignSystemContext";
import { getPidsInCode } from "../utils/astUtils";
import { getPidsInCode as vueGetPidsInCode } from "../utils/vueAstUtils";
import { FrameAppearanceSection } from "./FrameAppearanceSection";
import { FrameHistory } from "./history/FrameHistory";
import { DeletedFramesNotice } from "./trash/FrameTrash";
import { FrameSizeInput, type FrameSizePreset } from "./FrameSizeInput";
import { PreviewSwitcher } from "./chrome/PreviewSwitcher";
import { Row, Stack } from "../ui/Stack/Stack";
import { Text, Eyebrow } from "../ui/Text/Text";
import { Button } from "../ui/Button/Button";
import { Textarea } from "../ui/Field/Field";
import { Card } from "../ui/Card/Card";
import { Badge, CountBadge } from "../ui/Badge/Badge";
import { Divider } from "../ui/Page/Page";
import { DetailsSection } from "../ui/Editor/Panels";
import { CommentCard } from "../ui/Chat/Comment";
import { commentAuthor } from "../utils/commentAuthor";
import { runtimeConfig } from "../lib/runtimeConfig";

export const Sidebar: React.FC<{
  centerOnFrame?: (frameId: string, targetScale?: number) => void;
  viewerWidthOverride?: number | "auto" | null;
  onViewerWidthChange?: (width: number | "auto" | null) => void;
}> = ({
  centerOnFrame,
  viewerWidthOverride,
  onViewerWidthChange,
}) => {
  const {
    projects,
    activeProjectId,
    activeSnapshotId,
    isReadOnly,
    updateProject,
    updateState,
    resolveComment,
    setFocusedCommentTarget,
  } = useProject();
  const { activeAdapter, activeAdapterStatus, themeMode, setThemeMode } = useDesignSystem();
  const project = projects.find((b) => b.id === activeProjectId);
  const currentDataSource = activeSnapshotId
    ? project?.snapshots?.find((s) => s.id === activeSnapshotId)?.data
    : project;

  // Orphaned comments (element deleted in live project). Memoized to avoid parsing
  // every state's code on every keystroke.
  const orphanedComments = useMemo(() => {
    if (!project) return [];
    const comments = project.comments || [];
    const candidates = comments.filter(
      (c) => !c.resolved && !c.parentId && c.targetType === "element" && c.targetId,
    );
    if (candidates.length === 0) return [];
    // getPidsInCode runs Babel for React, @vue/compiler-dom for Vue.
    // Without this dispatch, every Vue project showed all element-targeted
    // comments as orphaned (Babel returns nothing for Vue templates), so the
    // sidebar pill displayed a false-positive warning count.
    const pidsFn = (project.framework ?? 'react') === 'vue' ? vueGetPidsInCode : getPidsInCode;
    const livePids = new Set<string>();
    for (const s of project.states) {
      if (s.code) for (const pid of pidsFn(s.code)) livePids.add(pid);
    }
    return candidates.filter((c) => !livePids.has(c.targetId!));
  }, [project]);

  const [editingGoal, setEditingGoal] = useState(false);
  const [editingDescription, setEditingDescription] = useState(false);
  // The states list, transitions, and Agents chat that used to live here now
  // each have their own dock window (issue #154); this surface is the project
  // Details only (goal / description / dimensions / frame appearance / DS).

  if (!project) return null;

  return (
    <Stack as="aside" grow minHeight={0} maxHeight="100%">
      <Stack grow scroll padding={4} gap={5}>
        {/* Component-editing banner (issue #164). A component project IS the
            design system's pending edit, not a copy of it — say so, because
            nothing else on the canvas distinguishes it from ordinary design
            work, and the difference is what makes Revert and Handoff mean what
            they mean. Shown even in read-only (preview) mode: knowing what
            you're looking at matters more there, not less. */}
        {project?.componentContext && (
          <Card tone="outline" padding={3}>
            <Stack gap={2}>
              <Stack gap={0.5}>
                <Text size="sm" weight="medium">
                  Editing the {project.componentContext.componentName} component
                </Text>
                <Text size="xs" tone="secondary">
                  {project.componentContext.componentSourcePath || 'Source file: not recorded'}
                </Text>
              </Stack>
              <Text size="xs" tone="secondary">
                {runtimeConfig().localMode
                  ? "These frames are a pending change to the design system. They stay pending until you hand them off."
                  : "These frames are a pending change to the design system. They stay pending, and visible to your whole workspace, until you hand them off."}
              </Text>
            </Stack>
          </Card>
        )}
        {!activeSnapshotId && <DeletedFramesNotice />}
        {!activeSnapshotId && <FrameHistory key={project.id} projectId={project.id} />}
        {!isReadOnly && (
          <>
            {/* Goal */}
            <DetailsSection
              label="Goal"
              action={!editingGoal && (
                <Button variant="ghost" size="sm" onClick={() => setEditingGoal(true)}>
                  Edit
                </Button>
              )}
            >
              {editingGoal ? (
                <Stack gap={2} align="start">
                  <Textarea
                    value={project.goal}
                    onChange={(e) => updateProject({ goal: e.target.value })}
                    placeholder="What is the goal of this project?"
                    autoFocus
                  />
                  <Button size="sm" onClick={() => setEditingGoal(false)}>
                    Done
                  </Button>
                </Stack>
              ) : (
                <Text as="p" size="base" tone={project.goal ? "primary" : "secondary"} lineHeight="normal">
                  {project.goal || "No goal set."}
                </Text>
              )}
            </DetailsSection>

            {/* Description */}
            <DetailsSection
              label="Description"
              action={!editingDescription && (
                <Button variant="ghost" size="sm" onClick={() => setEditingDescription(true)}>
                  Edit
                </Button>
              )}
            >
              {editingDescription ? (
                <Stack gap={2} align="start">
                  <Textarea
                    value={project.description}
                    onChange={(e) =>
                      updateProject({ description: e.target.value })
                    }
                    placeholder="E.g., Must work on mobile..."
                    autoFocus
                  />
                  <Button size="sm" onClick={() => setEditingDescription(false)}>
                    Done
                  </Button>
                </Stack>
              ) : (
                <Text as="p" size="base" tone={project.description ? "primary" : "secondary"} lineHeight="normal">
                  {project.description || "No description set."}
                </Text>
              )}
            </DetailsSection>

            {/* Global Dimensions — two FrameSizeInput comboboxes (same control
                as the per-frame headers) that set width and height across every
                state. Show "Mixed" when states differ. Per-frame pickers in the
                frame header still override individual states. */}
            <DetailsSection label="Global Dimensions">
              {(() => {
                // Match the per-frame picker labels; the combobox dropdown
                // already shows the px value alongside each preset.
                const widthPresets: FrameSizePreset[] = [
                  { label: 'Responsive', value: 'auto' },
                  { label: 'Mobile S', value: 320 },
                  { label: 'Mobile M', value: 375 },
                  { label: 'Mobile L', value: 414 },
                  { label: 'iPhone 17 Pro', value: 430 },
                  { label: 'Tablet', value: 768 },
                  { label: 'Laptop', value: 1024 },
                  { label: 'Desktop', value: 1440 },
                ];
                const heightPresets: FrameSizePreset[] = [
                  { label: 'Short', value: 480 },
                  { label: 'Default', value: 600 },
                  { label: 'iPhone SE', value: 667 },
                  { label: 'Laptop', value: 800 },
                  { label: 'Desktop', value: 900 },
                  { label: 'iPhone 17 Pro', value: 932 },
                  { label: 'Tablet', value: 1024 },
                ];
                const states = currentDataSource?.states ?? [];
                const firstWidth = states[0]?.width ?? 'auto';
                const allWidthMatch =
                  states.length > 0 && states.every((s: import("../types").State) => (s.width ?? 'auto') === firstWidth);
                const firstHeight = states[0]?.height ?? 600;
                const allHeightMatch =
                  states.length > 0 && states.every((s: import("../types").State) => (s.height ?? 600) === firstHeight);

                const applyWidth = (w: number | 'auto') => {
                  for (const s of states as import("../types").State[]) updateState(s.id, { width: w });
                };
                const applyHeight = (h: number | 'auto') => {
                  if (typeof h !== 'number') return;
                  for (const s of states as import("../types").State[]) updateState(s.id, { height: h });
                };

                return (
                  <Row gap={2} align="stretch">
                    <Stack grow>
                      <FrameSizeInput
                        dim="W"
                        value={firstWidth}
                        presets={widthPresets}
                        allowAuto
                        min={200}
                        mixed={!allWidthMatch}
                        fullWidth
                        title="Width across all states"
                        onChange={applyWidth}
                      />
                    </Stack>
                    <Stack grow>
                      <FrameSizeInput
                        dim="H"
                        value={firstHeight}
                        presets={heightPresets}
                        min={200}
                        mixed={!allHeightMatch}
                        fullWidth
                        menuAlign="end"
                        title="Height across all states"
                        onChange={applyHeight}
                      />
                    </Stack>
                  </Row>
                );
              })()}
            </DetailsSection>

            {/* States and Transitions moved to their own dock windows. */}
            <DetailsSection>
              <FrameAppearanceSection />
            </DetailsSection>
          </>
        )}

        {activeSnapshotId &&
          (() => {
            const snapshotComments = (project.comments || []).filter(
              (c) => c.snapshotId === activeSnapshotId,
            );
            const rootComments = snapshotComments.filter(
              (c) => !c.resolved && !c.parentId && c.targetType === "element",
            );
            const resolvedRootComments = snapshotComments.filter(
              (c) => c.resolved && !c.parentId && c.targetType === "element",
            );
            const getReplies = (parentId: string) =>
              snapshotComments.filter((c) => c.parentId === parentId);
            const snapshot = project.snapshots?.find(
              (s) => s.id === activeSnapshotId,
            );

            // Build a set of persistent IDs present in the snapshot's state code.
            // A comment is orphaned (within this snapshot) when its pid is absent here.
            // Snapshots inherit the project's framework (single-framework per
            // project, immutable), so dispatch on project.framework.
            const existingElementIds = new Set<string>();
            const snapshotPidsFn = (project.framework ?? 'react') === 'vue'
              ? vueGetPidsInCode
              : getPidsInCode;
            if (snapshot?.data) {
              for (const s of snapshot.data.states) {
                if (s.code) {
                  for (const pid of snapshotPidsFn(s.code)) {
                    existingElementIds.add(pid);
                  }
                }
              }
            }

            // Group root comments by stateId
            const commentsByState = rootComments.reduce<
              Record<string, typeof rootComments>
            >((acc, c) => {
              const key = c.stateId || "unknown";
              if (!acc[key]) acc[key] = [];
              acc[key].push(c);
              return acc;
            }, {});

            // Pin numbering: sequential across all states
            let pinCounter = 0;
            const pinNumbers = new Map<string, number>();
            for (const stateId of Object.keys(commentsByState)) {
              const seen = new Set<string>();
              for (const c of commentsByState[stateId]) {
                if (c.targetId && !seen.has(c.targetId)) {
                  seen.add(c.targetId);
                  pinCounter++;
                  pinNumbers.set(c.targetId, pinCounter);
                }
              }
            }

            const navigateToComment = (comment: { stateId?: string; targetId?: string; targetType?: string }) => {
              if (!comment.stateId) return;
              centerOnFrame?.(comment.stateId, 1);
              if (comment.targetType === "element" && comment.targetId) {
                setFocusedCommentTarget({
                  stateId: comment.stateId,
                  targetId: comment.targetId,
                });
              }
            };

            return (
              <>
                {/* Screen width preview */}
                <DetailsSection label="Preview Width">
                  <Row gap={1.5} wrap>
                    {[
                      { label: "Original", value: null },
                      { label: "Mobile S", value: 320 },
                      { label: "Mobile M", value: 375 },
                      { label: "Mobile L", value: 414 },
                      { label: "Tablet", value: 768 },
                      { label: "Laptop", value: 1024 },
                      { label: "Desktop", value: 1440 },
                    ].map((opt) => {
                      const isActive = viewerWidthOverride === opt.value;
                      return (
                        <Button
                          key={String(opt.value)}
                          size="sm"
                          variant={isActive ? "primary" : "secondary"}
                          aria-pressed={isActive}
                          onClick={() =>
                            onViewerWidthChange?.(
                              opt.value as number | "auto" | null,
                            )
                          }
                        >
                          {opt.label}
                        </Button>
                      );
                    })}
                  </Row>
                </DetailsSection>

                <DetailsSection
                  heading
                  label="Comments"
                  action={rootComments.length > 0 && (
                    <CountBadge count={rootComments.length} active />
                  )}
                >
                  <Stack gap={3}>
                    <Text as="p" size="sm" tone="secondary">
                      Click an element on the canvas to leave a comment.
                    </Text>

                    <Stack gap={2}>
                      {Object.entries(commentsByState).map(
                        ([stateId, comments]) => {
                          const stateName =
                            snapshot?.data?.states.find((s) => s.id === stateId)
                              ?.name || stateId;
                          return (
                            <Stack key={stateId} gap={1.5}>
                              <Eyebrow>{stateName}</Eyebrow>
                              {comments.map((comment) => {
                                const isOrphaned = comment.targetId
                                  ? !existingElementIds.has(comment.targetId)
                                  : false;
                                const replyCount = getReplies(comment.id).length;
                                const pinNum = comment.targetId
                                  ? pinNumbers.get(comment.targetId)
                                  : undefined;

                                return (
                                  <CommentCard
                                    key={comment.id}
                                    tone={isOrphaned ? "warning" : "accent"}
                                    onClick={() => navigateToComment(comment)}
                                  >
                                    <Stack gap={1}>
                                      <Row justify="between">
                                        <Row gap={1.5}>
                                          {isOrphaned ? (
                                            <Text size="base" title="Element removed">
                                              &#9888;
                                            </Text>
                                          ) : pinNum !== undefined ? (
                                            <CountBadge count={pinNum} active />
                                          ) : null}
                                          {commentAuthor(comment) && (
                                            <Text size="xs" weight="semibold">
                                              {commentAuthor(comment)}
                                            </Text>
                                          )}
                                        </Row>
                                        {isOrphaned && (
                                          <Text size="3xs" tone="warning" weight="semibold">
                                            Element removed
                                          </Text>
                                        )}
                                      </Row>
                                      <Text as="p" size="sm" clamp={2}>
                                        {comment.text}
                                      </Text>
                                      <Row justify="between">
                                        {replyCount > 0 ? (
                                          <Text size="2xs" tone="secondary">
                                            {replyCount}{" "}
                                            {replyCount === 1 ? "reply" : "replies"}
                                          </Text>
                                        ) : <span />}
                                        <Button
                                          variant="link"
                                          size="sm"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            resolveComment(comment.id);
                                          }}
                                        >
                                          Resolve
                                        </Button>
                                      </Row>
                                    </Stack>
                                  </CommentCard>
                                );
                              })}
                            </Stack>
                          );
                        },
                      )}
                      {rootComments.length === 0 && (
                        <Stack paddingY={4}>
                          <Text as="p" size="sm" tone="secondary" align="center">
                            No comments yet.
                          </Text>
                        </Stack>
                      )}
                    </Stack>

                    {/* Resolved comments */}
                    {resolvedRootComments.length > 0 && (
                      <Stack gap={3}>
                        <Divider />
                        <Stack gap={1.5}>
                          <Eyebrow>Resolved ({resolvedRootComments.length})</Eyebrow>
                          {resolvedRootComments.map((comment) => {
                            const replyCount = getReplies(comment.id).length;
                            return (
                              <CommentCard
                                key={comment.id}
                                onClick={() => navigateToComment(comment)}
                              >
                                <Stack gap={0.5}>
                                  <Row gap={1.5}>
                                    <Text size="xs" tone="tertiary">
                                      &#10003;
                                    </Text>
                                    {commentAuthor(comment) && (
                                      <Text size="2xs" weight="semibold" tone="tertiary">
                                        {commentAuthor(comment)}
                                      </Text>
                                    )}
                                  </Row>
                                  <Text as="p" size="xs" tone="tertiary" clamp={1}>
                                    <s>{comment.text}</s>
                                  </Text>
                                  {replyCount > 0 && (
                                    <Text size="3xs" tone="tertiary">
                                      {replyCount}{" "}
                                      {replyCount === 1 ? "reply" : "replies"}
                                    </Text>
                                  )}
                                </Stack>
                              </CommentCard>
                            );
                          })}
                        </Stack>
                      </Stack>
                    )}
                  </Stack>
                </DetailsSection>
              </>
            );
          })()}
        {/* Orphaned comments (edit mode only) — comments whose target element was deleted */}
        {!isReadOnly && project && orphanedComments.length > 0 && (() => {
          const orphans = orphanedComments;
          return (
            <DetailsSection
              heading
              label="Orphaned Comments"
              action={<Badge tone="warning">{orphans.length}</Badge>}
            >
              <Stack gap={2}>
                <Text as="p" size="xs" tone="secondary">
                  These comments pointed to elements that have since been removed.
                </Text>
                <Stack gap={1.5}>
                  {orphans.map(comment => (
                    <CommentCard key={comment.id} tone="warning">
                      <Stack gap={1}>
                        <Row justify="between">
                          <Text size="xs" weight="semibold">
                            {commentAuthor(comment) ?? 'Comment'}
                          </Text>
                          <Button variant="link" size="sm" onClick={() => resolveComment(comment.id)}>
                            Resolve
                          </Button>
                        </Row>
                        <Text as="p" size="sm" clamp={2}>
                          {comment.text}
                        </Text>
                      </Stack>
                    </CommentCard>
                  ))}
                </Stack>
              </Stack>
            </DetailsSection>
          );
        })()}

        {/* Design System (read-only, set at project creation) */}
        {!activeSnapshotId && (
          <DetailsSection label="Design System" end>
            <Stack gap={2}>
              <Row justify="between" gap={2}>
                <Text
                  size="base"
                  tone={
                    activeAdapterStatus.kind === 'error'
                      ? 'error'
                      : activeAdapterStatus.kind === 'missing'
                      ? 'warning'
                      : 'primary'
                  }
                >
                  {activeAdapterStatus.kind === 'error'
                    ? `${activeAdapterStatus.name} (failed)`
                    : activeAdapterStatus.kind === 'pending'
                    ? `${activeAdapterStatus.name} (loading)`
                    : activeAdapterStatus.kind === 'missing'
                    ? `${activeAdapterStatus.requestedId} (not found)`
                    : activeAdapter.name}
                </Text>
                {/* Theme mode toggle appears only when the active design system
                    declared both light and dark. The resolver pre-evaluates
                    provider props per mode via `$mode` markers, so clicking
                    swaps the provider tree without reloading the library. */}
                {activeAdapter.themeModes && activeAdapter.themeModes.length > 1 && (
                  <Button
                    size="sm"
                    onClick={() => setThemeMode(themeMode === 'dark' ? 'light' : 'dark')}
                    title={`Switch to ${themeMode === 'dark' ? 'light' : 'dark'} mode`}
                    aria-label="Toggle theme mode"
                  >
                    {themeMode === 'dark' ? '☽ Dark' : '☀ Light'}
                  </Button>
                )}
              </Row>
              {/* Live ⇄ Preview (issue #164). Renders nothing unless this design
                  system has a preview row, so most projects never see it. */}
              <PreviewSwitcher />
            </Stack>
          </DetailsSection>
        )}

      </Stack>
    </Stack>
  );
};
