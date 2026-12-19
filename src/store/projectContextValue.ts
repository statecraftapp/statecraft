/**
 * Shape of the value returned by `useProject()`. Extracted so both the
 * editor-side ProjectContext (Convex-backed) and the canvas-side
 * CanvasProjectContext (bridge-backed, no auth) implement the same
 * surface. Copied frame-host components can then compile against either
 * without per-bundle if-branches.
 */

import type { TrashedFrame } from '../collab/frameTrash';
import type { Id } from '../../convex/_generated/dataModel';
import type {
  Comment,
  Project,
  State,
  StickyNote,
  Transition,
  UINode,
} from '../types';
import type { SnapshotViewBody } from '../bridge/protocol';

/**
 * A design-system pick made from the new-project onboarding window. `builtin`
 * keys come from the gallery (always React); `adapter` references a design
 * system already in the workspace (which may be Vue, triggering a framework
 * re-base).
 */
export type OnboardingDsChoice =
  | { kind: 'builtin'; key: string }
  | { kind: 'adapter'; adapterId: string; framework: 'react' | 'vue' };

export interface ProjectContextType {
  projects: Project[];
  activeProjectId: string | null;
  activeWorkspaceId: Id<'workspaces'> | null;
  activeSnapshotId: string | null;
  // Body of the snapshot being viewed (route `/s/:snapshotId`), fetched from
  // Convex since snapshot bodies are externalized. `null` when not viewing one.
  activeSnapshotBody: SnapshotViewBody | null;
  activeStateId: string;
  activeElementId: string | null;
  selectedElementIds: string[];
  selectedStateIds: string[];
  selectedTransitionId: string | null;
  selectedStickyNoteId: string | null;
  pickElementForTransitionId: string | null;
  pickStateForTransitionId: string | null;
  enteredContainerId: string | null;
  // Figma-strict click model: the frame the user has "stepped into" to edit its
  // elements (double-click to enter, Escape/click-out to leave). null =
  // object-level, where a click selects the whole frame. Canvas-side behavior.
  enteredFrameId: string | null;
  editingElementId: string | null;
  placementSnippet: string | null;
  commentPlacementMode: boolean;
  showCommentsInEdit: boolean;
  canEdit: boolean;
  isReadOnly: boolean;
  /** Active project's framework is Vue (else React). Fixed for a project's life. */
  isVue: boolean;

  setActiveProjectId: (id: string | null) => void;
  setActiveWorkspaceId: (id: Id<'workspaces'>) => void;
  setActiveSnapshotId: (id: string | null) => void;
  createProject: (name: string, goal: string, designSystemId: string, framework?: 'react' | 'vue') => void;
  // Frictionless "New project": creates an auto-named, blank Plain HTML / React
  // scratch project and opens it, flagging it so the onboarding window appears.
  createBlankScratchProject: () => Promise<void>;
  // Id of the just-created project for which the onboarding window should show
  // (one-shot). Null when no window is pending.
  pendingOnboardingProjectId: string | null;
  // Clears the onboarding signal (also the "Start from scratch" / close action).
  dismissOnboarding: () => void;
  // Applies an onboarding design-system pick to the active project: a live
  // same-framework swap, or a framework re-base (which reloads the editor).
  selectOnboardingDesignSystem: (choice: OnboardingDsChoice) => Promise<void>;
  duplicateProject: (id: string, name: string, goal: string) => Promise<void>;

  setActiveStateId: (id: string) => void;
  setActiveElementId: (id: string | null) => void;
  setSelectedElementIds: (ids: string[]) => void;
  toggleElementSelection: (id: string) => void;
  setSelectedStateIds: (ids: string[]) => void;
  toggleStateSelection: (id: string) => void;
  setSelectedTransitionId: (id: string | null) => void;
  setSelectedStickyNoteId: (id: string | null) => void;
  setPickElementForTransitionId: (id: string | null) => void;
  setPickStateForTransitionId: (id: string | null) => void;
  updateTransition: (transitionId: string, updates: Partial<Transition>) => void;
  attachTransitionToElement: (transitionId: string, pid: string | null) => void;
  setEnteredContainerId: (id: string | null) => void;
  setEnteredFrameId: (id: string | null) => void;
  setEditingElementId: (id: string | null) => void;
  setPlacementSnippet: (snippet: string | null) => void;
  setCommentPlacementMode: (on: boolean) => void;
  setShowCommentsInEdit: (on: boolean) => void;
  updateProject: (updates: Partial<Project>) => void;
  replaceProjectContent: (data: {
    states: State[];
    transitions: Transition[];
    name?: string;
    goal?: string;
    description?: string;
    designSystemId?: string;
  }) => void;
  addState: (state: State) => void;
  updateState: (stateId: string, updates: Partial<State>) => void;
  updateStatePosition: (stateId: string, pos: { x: number; y: number }) => void;
  updateStatePositions: (moves: Array<{ id: string; x: number; y: number }>) => void;
  updateStateCode: (stateId: string, code: string) => void;
  updateTwoStateCodes: (aStateId: string, aCode: string, bStateId: string, bCode: string) => void;
  /** Moves the frame to Trash. */
  removeState: (stateId: string) => void;
  /** The last deleted first. */
  framesInTrash: TrashedFrame[];
  /** The frames this person deleted last, until the notice is dismissed. */
  deletedFrameIds: string[];
  dismissDeletedFrames: () => void;
  restoreFrames: (ids: string[]) => void;
  addTransition: (transition: Transition) => void;
  removeTransition: (transitionId: string) => void;
  addNodeToState: (stateId: string, node: UINode) => void;
  updateNodeInState: (stateId: string, nodeId: string, updates: Partial<UINode>) => void;
  removeNodeFromState: (stateId: string, nodeId: string) => void;

  createSnapshot: (name?: string, description?: string) => string | undefined;
  // Version created by an in-editor chat turn (tagged source:'agent'). `dedupe`
  // reuses the latest existing version when the canvas is unchanged. Returns the
  // version id (existing or new), or undefined if no doc is loaded.
  createAgentSnapshot: (opts: {
    name?: string;
    phase: 'before' | 'after';
    dedupe?: boolean;
  }) => string | undefined;
  // Async: snapshot bodies live in Convex storage, so restore may fetch the
  // body before applying it. Rejects with a user-facing message if the body is
  // unavailable (e.g. its blob was deleted).
  restoreSnapshot: (snapshotId: string) => Promise<void>;
  deleteSnapshot: (snapshotId: string) => void;
  renameSnapshot: (snapshotId: string, name: string) => void;

  addComment: (comment: Omit<Comment, 'id' | 'timestamp' | 'resolved' | 'author' | 'snapshotId'>) => void;
  resolveComment: (commentId: string) => void;
  resolveAllComments: () => void;
  focusedCommentTarget: { stateId: string; targetId: string } | null;
  setFocusedCommentTarget: (t: { stateId: string; targetId: string } | null) => void;

  addStickyNote: (note: StickyNote) => void;
  updateStickyNote: (noteId: string, updates: Partial<StickyNote>) => void;
  removeStickyNote: (noteId: string) => void;
  stickyPlacementMode: boolean;
  setStickyPlacementMode: (on: boolean) => void;

  // Frame creation. Every canvas object is a frame (a state) now, so the
  // unified create path pushes a state at an explicit position.
  addFrame: (frame: {
    id?: string;
    name?: string;
    x: number;
    y: number;
    width?: number;
    height?: number;
    code: string;
    order?: number;
  }) => void;
  addFrames: (
    frames: Array<{
      id?: string;
      name?: string;
      x: number;
      y: number;
      width?: number;
      height?: number;
      code: string;
      order?: number;
    }>,
  ) => void;
  // Drag an element out onto empty canvas → spawn a new frame holding it.
  createFrameFromElement: (
    sourceStateId: string,
    sourceElementId: string,
    x: number,
    y: number,
    mode: 'move' | 'copy',
    size?: { width: number; height: number },
  ) => string | null;
  createFramesFromElements: (
    sourceStateId: string,
    sources: Array<{
      elementId: string;
      x: number;
      y: number;
      size?: { width: number; height: number };
    }>,
    mode: 'move' | 'copy',
  ) => string[] | null;

  reorderStates: (oldIndex: number, newIndex: number) => void;

  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}
