import React, { useState } from "react";
import { useProject } from "../store/ProjectContext";
import { useParseError } from "../utils/parseErrorStore";
import { useRuntimeError } from "../utils/runtimeErrorStore";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Pencil1Icon, TrashIcon } from "@radix-ui/react-icons";
import { Stack } from "../ui/Stack/Stack";
import { Button } from "../ui/Button/Button";
import { Input } from "../ui/Field/Field";
import { PanelFooter, StateChip, StateChipAction, StateChipInput } from "../ui/Editor/Panels";

interface SortableStateItemProps {
  state: import("../types").State;
  isActive: boolean;
  isRemovable: boolean;
  onClick: () => void;
  onRemove: (e: React.MouseEvent) => void;
  onRename: (name: string) => void;
}

const SortableStateItem: React.FC<SortableStateItemProps> = ({
  state,
  isActive,
  isRemovable,
  onClick,
  onRemove,
  onRename,
}) => {
  const { attributes, listeners, setNodeRef, transform, transition } =
    useSortable({ id: state.id });
  const parseError = useParseError(state.id);
  const runtimeError = useRuntimeError(state.id);
  const errorTooltip = parseError
    ? `Syntax error${parseError.line ? ` on line ${parseError.line}` : ''}: ${parseError.message}`
    : runtimeError
      ? `Will not render: ${runtimeError.message}`
      : null;

  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(state.name);

  // Snap draft back to the canonical name whenever it changes externally
  // (e.g. another collaborator renames it, or we exit/re-enter editing).
  React.useEffect(() => {
    if (!editing) setDraftName(state.name);
  }, [state.name, editing]);

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== state.name) onRename(trimmed);
    else setDraftName(state.name);
    setEditing(false);
  };

  return (
    <StateChip
      ref={setNodeRef}
      style={style}
      active={isActive}
      editing={editing}
      onClick={editing ? undefined : onClick}
      handleProps={{ ...attributes, ...listeners }}
      status={errorTooltip ? { tone: parseError ? "warning" : "error", label: errorTooltip } : null}
      name={editing ? (
        <StateChipInput
          type="text"
          autoFocus
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            } else if (e.key === "Escape") {
              setDraftName(state.name);
              setEditing(false);
            }
            e.stopPropagation();
          }}
        />
      ) : state.name}
      actions={editing ? null : (
        <>
          <StateChipAction
            label="Rename state"
            onClick={(e) => {
              e.stopPropagation();
              setDraftName(state.name);
              setEditing(true);
            }}
          >
            <Pencil1Icon width={12} height={12} />
          </StateChipAction>
          {isRemovable && (
            <StateChipAction label="Delete state" onClick={onRemove}>
              <TrashIcon width={12} height={12} />
            </StateChipAction>
          )}
        </>
      )}
    />
  );
};

// The project's states list — drag-to-reorder, inline rename, error dots, and
// the add-state form. Extracted from the old left Sidebar into its own dock
// window (issue #154) so it doesn't bloat the Details card. Snapshot-aware,
// though the dock only surfaces it in edit mode.
export const StatesPanel: React.FC<{
  /** Pan + zoom the canvas to a frame (posts scroll-to-state). The frame's DOM
      node lives in the cross-origin canvas iframe, so bringing a clicked state
      into view has to go over the bridge. */
  centerOnFrame?: (frameId: string, targetScale?: number) => void;
}> = ({ centerOnFrame }) => {
  const {
    projects,
    activeProjectId,
    activeSnapshotId,
    activeStateId,
    setActiveStateId,
    setActiveElementId,
    addState,
    updateState,
    removeState,
    reorderStates,
  } = useProject();
  const project = projects.find((b) => b.id === activeProjectId);
  const currentDataSource = activeSnapshotId
    ? project?.snapshots?.find((s) => s.id === activeSnapshotId)?.data
    : project;

  const [newStateName, setNewStateName] = useState("");

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  if (!project) return null;

  const handleAddState = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newStateName.trim()) return;
    const id = newStateName.trim().toLowerCase().replace(/\s+/g, "-");
    addState({ id, name: newStateName.trim(), nodes: [] });
    setNewStateName("");
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id && currentDataSource) {
      const oldIndex = currentDataSource.states.findIndex(
        (s: import("../types").State) => s.id === active.id,
      );
      const newIndex = currentDataSource.states.findIndex(
        (s: import("../types").State) => s.id === over.id,
      );
      reorderStates(oldIndex, newIndex);
    }
  };

  return (
    <Stack grow minHeight={0}>
      <Stack grow scroll padding={3}>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={
            currentDataSource?.states.map(
              (s: import("../types").State) => s.id,
            ) || []
          }
          strategy={verticalListSortingStrategy}
        >
          <Stack gap={2} wrap>
            {currentDataSource?.states.map((state: import("../types").State) => (
              <SortableStateItem
                key={state.id}
                state={state}
                isActive={activeStateId === state.id}
                isRemovable={currentDataSource.states.length > 1}
                onClick={() => {
                  if (activeStateId !== state.id) {
                    setActiveStateId(state.id);
                    setActiveElementId(null);
                  }
                  centerOnFrame?.(state.id);
                }}
                onRemove={(e) => {
                  e.stopPropagation();
                  removeState(state.id);
                }}
                onRename={(name) => updateState(state.id, { name })}
              />
            ))}
          </Stack>
        </SortableContext>
      </DndContext>
      </Stack>
      <PanelFooter onSubmit={handleAddState}>
        <Input
          type="text"
          value={newStateName}
          onChange={(e) => setNewStateName(e.target.value)}
          placeholder="New state name..."
        />
        <Button type="submit">+</Button>
      </PanelFooter>
    </Stack>
  );
};
