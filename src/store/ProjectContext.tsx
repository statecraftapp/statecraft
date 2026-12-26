import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as Y from 'yjs';
import { useAction, useBackend, useMutation, useQuery } from '../../server/runtime/react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { Project, State, StickyNote, Transition, UINode, Comment, Snapshot } from '../types';
import { getActiveCanvasPorts, subscribeCanvasPorts } from '../bridge/parentBridge';
import { onPortMessage, postOnPort, type SelectionPortMessage, type CommandPortMessage, type SnapshotViewBody } from '../bridge/protocol';
import {
  EMPTY_SELECTION_SHAPE,
  fromSelectionMessage,
  selectionShapeEqual,
  toSelectionMessage,
  type SelectionShape,
} from '../bridge/selectionShape';
import { isEditableTarget } from '../lib/isEditableTarget';
import {
  saveProject,
  createProjectFile,
  duplicateProjectFile,
  projectMetaFromRow,
  persistProjectDesignSystem,
  rebaseProjectFramework,
} from '../services/projectPersistence';
import { useProjectYDoc } from '../collab/useProjectYDoc';
import { hashSnapshotData } from '../utils/snapshotHash';
import {
  ORIGIN_LOCAL,
  frameOrder,
  setFrameOrder,
  ORIGIN_FROM_CANVAS,
  commentMapFromPlain,
  findCommentIndex,
  findSnapshotIndex,
  findStateMap,
  findTransitionIndex,
  getComments,
  getMeta,
  getSnapshots,
  getStates,
  getStickyNotes,
  getCanvasElements,
  getTransitions,
  snapshotMapFromPlain,
  stateMapFromPlain,
  stickyNoteMapFromPlain,
  findStickyNoteIndex,
  transitionMapFromPlain,
  yDocToProject,
  restoreFrame,
  trashFrame,
  trashedFrames,
} from '../collab/yjsSchema';
import { watchCodeEdits } from '../collab/codeEdits';
import { addFramesTo, freeFrameId, listTrash, replaceFrames, watchFrameDeletes, type TrashedFrame } from '../collab/frameTrash';
import { applyTextDiff } from '../collab/diffApply';
import { backfillStatePids } from '../collab/backfillPids';
import { useWorkspaceRole, canEditRole } from '../hooks/useWorkspaceRole';
import { useDesignSystem } from './DesignSystemContext';
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility';
import {
  getElementSource as vueGetElementSource,
  removeElement as vueRemoveElement,
  removeElements as vueRemoveElements,
  removeMarker as vueRemoveMarker,
  regeneratePidsInCode as vueRegeneratePidsInCode,
  parseTransitionProps as vueParseTransitionProps,
  getOutermostPid as vueGetOutermostPid,
  getTriggerPid as vueGetTriggerPid,
  updateElementPropByPid as vueUpdateElementPropByPid,
} from '../utils/vueAstUtils';
import {
  getOutermostPid,
  getTriggerPid,
  parseTransitionProps,
  updateElementPropByPid,
  getElementSource,
  removeElement,
  removeElements,
  removeMarker,
  regeneratePidsInCode,
} from '../utils/astUtils';
// `ProjectContextType` lives in `./projectContextValue` so the canvas
// bundle's CanvasProjectContext can target the same shape without
// pulling in this provider's Backend imports.
import type { ProjectContextType, OnboardingDsChoice } from './projectContextValue';
import {
  useProjectSelectorStore,
  useStoreProjectSelector,
  type ProjectSelectorStore,
} from './projectSelectorStore';


// Per-project localStorage flag so the onboarding window survives reloads until dismissed.
const onboardingPendingKey = (projectId: string) =>
  `statecraft:onboarding-pending:${projectId}`;

const ProjectContext = createContext<ProjectContextType | undefined>(undefined);
const ProjectStoreContext = createContext<ProjectSelectorStore | undefined>(undefined);

function sameTrashedFrames(a: TrashedFrame[], b: TrashedFrame[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.deletedAt !== y.deletedAt ||
      x.deletedBy !== y.deletedBy ||
      x.joins.length !== y.joins.length
    ) {
      return false;
    }
    for (let j = 0; j < x.joins.length; j++) {
      if (x.joins[j] !== y.joins[j]) return false;
    }
  }
  return true;
}

// Fold legacy free-floating `canvasElements` drafts into ordinary `State` frames.
type LegacyCanvasElement = {
  id: string;
  slug?: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  code: string;
  order?: number;
};

function frameNameFromSlug(slug: string | undefined, fallbackId: string): string {
  const base = (slug && slug.length > 0 ? slug : fallbackId).replace(/[-_]+/g, ' ').trim();
  if (!base) return 'Frame';
  return base.replace(/\b\w/g, (c) => c.toUpperCase());
}

function legacyDraftToState(el: LegacyCanvasElement): State {
  return {
    id: el.id,
    name: frameNameFromSlug(el.slug, el.id),
    nodes: [],
    code: el.code,
    width: el.width,
    height: el.height,
    x: el.x,
    y: el.y,
    order: el.order ?? 0,
  };
}

export const ProjectProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as {
    workspaceId?: string;
    projectId?: string;
    snapshotId?: string;
  };

  const activeWorkspaceId = (params.workspaceId ?? null) as Id<'workspaces'> | null;
  const activeProjectId = params.projectId ?? null;
  const activeSnapshotId = params.snapshotId ?? null;

  const currentUser = useQuery(api.users.me);
  // Slim query (no YAML bodies) shared with DesignSystemContext so Backend dedupes it.
  const workspaceDesignSystems = useQuery(
    api.designSystems.listSlimForWorkspace,
    activeWorkspaceId ? { workspaceId: activeWorkspaceId } : 'skip',
  );
  const workspaceRole = useWorkspaceRole(activeWorkspaceId);
  const canEdit = canEditRole(workspaceRole);
  // Preview mode is read-only (no edits, snapshots, or handoffs).
  const { isPreviewing, previewComponentsInView } = useDesignSystem();
  const isReadOnly = !!activeSnapshotId || !canEdit || isPreviewing;
  const notifyCommentAction = useAction(api.comments.notifyComment);
  // Find-or-create the workspace Plain HTML design system for scratch onboarding.
  const ensurePlainHtmlMutation = useMutation(api.designSystemGallery.ensurePlainHtml);
  const [pendingOnboardingProjectId, setPendingOnboardingProjectId] = useState<string | null>(null);
  // Snapshot bodies are stored in Backend storage (`backend/projectSnapshots.ts`) rather than the Y.Doc.
  const backend = useBackend();
  const generateSnapshotUploadUrl = useMutation(api.projectSnapshots.generateUploadUrl);
  const recordSnapshotData = useMutation(api.projectSnapshots.record);
  const removeSnapshotData = useMutation(api.projectSnapshots.remove);
  // In-flight snapshot uploads; awaited by restore so newly created snapshots are immediately available.
  const pendingSnapshotUploadsRef = useRef<Set<Promise<unknown>>>(new Set());
  // Fetched body for the currently viewed snapshot (`/s/:snapshotId`).
  const [activeSnapshotBody, setActiveSnapshotBody] = useState<SnapshotViewBody | null>(null);

  const remoteProjects = useQuery(
    api.projects.listForWorkspace,
    activeWorkspaceId ? { workspaceId: activeWorkspaceId } : 'skip',
  );

  // Full project body is fetched imperatively inside useProjectYDoc when seeding; Y.Doc is authoritative once mounted.

  // --- Ephemeral/session state (not URL-driven) ---
  const [activeStateId, setActiveStateId] = useState<string>(
    () => sessionStorage.getItem('activeStateId') || '',
  );
  const [selectedElementIds, setSelectedElementIdsState] = useState<string[]>([]);
  const [selectedTransitionId, setSelectedTransitionIdState] = useState<string | null>(null);
  const [selectedStickyNoteId, setSelectedStickyNoteIdState] = useState<string | null>(null);
  const [pickElementForTransitionId, setPickElementForTransitionIdState] = useState<string | null>(null);
  const [pickStateForTransitionId, setPickStateForTransitionIdState] = useState<string | null>(null);
  const activeElementId = selectedElementIds.length > 0
    ? selectedElementIds[selectedElementIds.length - 1]
    : null;
  const setSelectedElementIds = useCallback((ids: string[]) => {
    setSelectedElementIdsState(ids);
    if (ids.length > 0) {
      setSelectedTransitionIdState(null);
      setSelectedStickyNoteIdState(null);
    }
  }, []);
  const setActiveElementId = useCallback((id: string | null) => {
    setSelectedElementIdsState(id ? [id] : []);
    if (id) {
      setSelectedTransitionIdState(null);
      setSelectedStickyNoteIdState(null);
    }
  }, []);
  const toggleElementSelection = useCallback((id: string) => {
    setSelectedElementIdsState((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
    setSelectedTransitionIdState(null);
    setSelectedStickyNoteIdState(null);
  }, []);
  // Multi-frame selection (>= 2 frames) clears `activeStateId`; single-frame
  // selection uses `activeStateId` with `selectedStateIds` empty.
  const [selectedStateIds, setSelectedStateIdsState] = useState<string[]>([]);
  const setSelectedStateIds = useCallback((ids: string[]) => {
    if (ids.length >= 2) {
      setSelectedStateIdsState(ids);
      setActiveStateId('');
    } else {
      setSelectedStateIdsState([]);
      setActiveStateId(ids[0] ?? '');
    }
    if (ids.length > 0) {
      setSelectedElementIdsState([]);
      setSelectedTransitionIdState(null);
      setSelectedStickyNoteIdState(null);
    }
  }, []);
  const toggleStateSelection = useCallback((id: string) => {
    const base = selectedStateIds.length >= 2
      ? selectedStateIds
      : (activeStateId ? [activeStateId] : []);
    const next = base.includes(id) ? base.filter((x) => x !== id) : [...base, id];
    if (next.length >= 2) {
      setSelectedStateIdsState(next);
      setActiveStateId('');
    } else {
      setSelectedStateIdsState([]);
      setActiveStateId(next[0] ?? '');
    }
    setSelectedElementIdsState([]);
    setSelectedTransitionIdState(null);
    setSelectedStickyNoteIdState(null);
  }, [selectedStateIds, activeStateId]);
  const setSelectedTransitionId = useCallback((id: string | null) => {
    setSelectedTransitionIdState(id);
    if (id) {
      setSelectedElementIdsState([]);
      setSelectedStickyNoteIdState(null);
    }
  }, []);
  const setSelectedStickyNoteId = useCallback((id: string | null) => {
    setSelectedStickyNoteIdState(id);
    if (id) {
      setSelectedElementIdsState([]);
      setSelectedTransitionIdState(null);
    }
  }, []);
  const setPickElementForTransitionId = useCallback((id: string | null) => {
    setPickElementForTransitionIdState(id);
    if (id) setPickStateForTransitionIdState(null);
  }, []);
  const setPickStateForTransitionId = useCallback((id: string | null) => {
    setPickStateForTransitionIdState(id);
    if (id) setPickElementForTransitionIdState(null);
  }, []);
  const [focusedCommentTarget, setFocusedCommentTarget] = useState<{ stateId: string; targetId: string } | null>(null);
  const [enteredContainerId, setEnteredContainerId] = useState<string | null>(null);
  // Canvas-side click model state; kept here for ProjectContextType completeness.
  const [enteredFrameId, setEnteredFrameId] = useState<string | null>(null);
  const [editingElementId, setEditingElementId] = useState<string | null>(null);
  const [placementSnippet, setPlacementSnippetState] = useState<string | null>(null);
  const [commentPlacementMode, setCommentPlacementModeState] = useState<boolean>(false);
  const [stickyPlacementMode, setStickyPlacementModeState] = useState<boolean>(false);
  const setStickyPlacementMode = useCallback((on: boolean) => {
    setStickyPlacementModeState(on);
    if (on) {
      setPlacementSnippetState(null);
      setCommentPlacementModeState(false);
    }
  }, []);
  const [showCommentsInEdit, setShowCommentsInEdit] = useState<boolean>(true);

  // Mutually exclusive: turning one mode on turns the other off.
  const setPlacementSnippet = useCallback((snippet: string | null) => {
    setPlacementSnippetState(snippet);
    if (snippet) {
      setCommentPlacementModeState(false);
      setStickyPlacementModeState(false);
    }
  }, []);
  const setCommentPlacementMode = useCallback((on: boolean) => {
    setCommentPlacementModeState(on);
    if (on) {
      setPlacementSnippetState(null);
      setStickyPlacementModeState(false);
    }
  }, []);

  useEffect(() => {
    if (activeStateId) sessionStorage.setItem('activeStateId', activeStateId);
    else sessionStorage.removeItem('activeStateId');
  }, [activeStateId]);
  useEffect(() => { setEnteredContainerId(null); }, [activeStateId, activeProjectId]);
  useEffect(() => { setEnteredFrameId(null); }, [activeProjectId]);

  // --- Selection port (bidirectional) ---
  // `lastSyncedSelectionRef` records the last exchanged shape to prevent echo loops.
  const lastSyncedSelectionRef = useRef<SelectionShape>(EMPTY_SELECTION_SHAPE);

  // Enforce mutual exclusion between single active frame and multi-frame group.
  useEffect(() => {
    if (activeStateId && selectedStateIds.length > 0) setSelectedStateIdsState([]);
  }, [activeStateId, selectedStateIds.length]);

  const currentSelectionShape = useMemo<SelectionShape>(
    () => ({
      activeStateId: activeStateId || null,
      activeElementId,
      selectedElementIds,
      selectedStateIds,
      selectedTransitionId,
      selectedStickyNoteId,
      enteredContainerId,
      placementSnippet,
      commentPlacementMode,
      stickyPlacementMode,
      pickElementForTransitionId,
      pickStateForTransitionId,
      activeSnapshotId,
      isPreviewing,
    }),
    [
      activeStateId,
      activeElementId,
      selectedElementIds,
      selectedStateIds,
      selectedTransitionId,
      selectedStickyNoteId,
      enteredContainerId,
      placementSnippet,
      commentPlacementMode,
      stickyPlacementMode,
      pickElementForTransitionId,
      pickStateForTransitionId,
      activeSnapshotId,
      isPreviewing,
    ],
  );

  useEffect(() => {
    let stopInbound: (() => void) | null = null;
    const unsub = subscribeCanvasPorts((ports) => {
      stopInbound?.();
      stopInbound = null;
      if (!ports) return;
      stopInbound = onPortMessage<SelectionPortMessage>(ports.selectionPort, (msg) => {
        if (msg.kind !== 'selection-changed') return;
        const shape = fromSelectionMessage(msg);
        lastSyncedSelectionRef.current = shape;
        // Use raw setters; the canvas already applied selection interlocks.
        setActiveStateId(shape.activeStateId ?? '');
        setSelectedElementIdsState(shape.selectedElementIds.slice());
        setSelectedStateIdsState(shape.selectedStateIds.slice());
        setSelectedTransitionIdState(shape.selectedTransitionId);
        setSelectedStickyNoteIdState(shape.selectedStickyNoteId);
        setEnteredContainerId(shape.enteredContainerId);
        setPlacementSnippetState(shape.placementSnippet);
        setCommentPlacementModeState(shape.commentPlacementMode);
        setStickyPlacementModeState(shape.stickyPlacementMode);
        setPickElementForTransitionIdState(shape.pickElementForTransitionId);
        setPickStateForTransitionIdState(shape.pickStateForTransitionId);
      });
    });
    return () => {
      stopInbound?.();
      unsub();
    };
  }, []);

  useEffect(() => {
    if (selectionShapeEqual(currentSelectionShape, lastSyncedSelectionRef.current)) return;
    const ports = getActiveCanvasPorts();
    if (!ports) return;
    lastSyncedSelectionRef.current = currentSelectionShape;
    postOnPort<SelectionPortMessage>(ports.selectionPort, toSelectionMessage(currentSelectionShape));
  }, [currentSelectionShape]);

  useEffect(() => {
    // Dev-only reset helper; omitted in production builds.
    if (!import.meta.env.DEV) return;
    (window as unknown as { resetApp: () => void }).resetApp = () => {
      sessionStorage.removeItem('activeStateId');
      navigate({ to: '/' });
    };
    console.log("Run `window.resetApp()` in console to reset navigation state.");
  }, [navigate]);

  // --- Route-mirroring setters ---
  const setActiveProjectId = useCallback((id: string | null) => {
    if (!activeWorkspaceId) return;
    if (id === null) {
      navigate({
        to: '/w/$workspaceId',
        params: { workspaceId: activeWorkspaceId },
      });
      return;
    }
    navigate({
      to: '/w/$workspaceId/p/$projectId',
      params: { workspaceId: activeWorkspaceId, projectId: id },
    });
  }, [activeWorkspaceId, navigate]);

  const setActiveWorkspaceId = useCallback((id: Id<'workspaces'>) => {
    navigate({
      to: '/w/$workspaceId',
      params: { workspaceId: id },
    });
  }, [navigate]);

  const setActiveSnapshotId = useCallback((id: string | null) => {
    if (!activeWorkspaceId || !activeProjectId) return;
    if (id === null) {
      navigate({
        to: '/w/$workspaceId/p/$projectId',
        params: { workspaceId: activeWorkspaceId, projectId: activeProjectId },
      });
      return;
    }
    navigate({
      to: '/w/$workspaceId/p/$projectId/s/$snapshotId',
      params: {
        workspaceId: activeWorkspaceId,
        projectId: activeProjectId,
        snapshotId: id,
      },
    });
  }, [activeWorkspaceId, activeProjectId, navigate]);

  // --- Remote list of projects ---
  const [localProjects, setLocalProjects] = useState<Project[]>([]);
  useEffect(() => {
    if (!remoteProjects) return;
    setLocalProjects(remoteProjects.map((row) => projectMetaFromRow(row)));
  }, [remoteProjects]);

  // --- Active project Y.Doc + projection ---
  // Drop the live Y.Doc when a project is in Trash so restoring opens a fresh one.
  const inTrash = !!useQuery(
    api.trash.forProject,
    activeProjectId ? { projectId: activeProjectId } : 'skip',
  );
  const ydocProjectId =
    activeProjectId && !activeProjectId.startsWith('p-pending-') && !inTrash
      ? (activeProjectId as Id<'projects'>)
      : null;

  const ydoc = useProjectYDoc({
    projectId: ydocProjectId,
    seedProject: null,
  });

  const [activeProjection, setActiveProjection] = useState<Project | null>(null);
  const [framesInTrash, setFramesInTrash] = useState<TrashedFrame[]>([]);
  const [deletedFrameIds, setDeletedFrameIds] = useState<string[]>([]);
  useEffect(() => {
    setDeletedFrameIds([]);
    if (!ydoc) {
      setActiveProjection(null);
      setFramesInTrash((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const fire = () => {
      setActiveProjection((prev) => yDocToProject(ydoc, prev ?? undefined));
      setFramesInTrash((prev) => {
        const next = listTrash(ydoc);
        return sameTrashedFrames(prev, next) ? prev : next;
      });
    };
    fire();
    ydoc.on('update', fire);
    return () => { ydoc.off('update', fire); };
  }, [ydoc]);

  useEffect(
    () => (ydoc ? watchCodeEdits(ydoc, currentUser?._id) : undefined),
    [ydoc, currentUser?._id],
  );
  useEffect(
    () => (ydoc ? watchFrameDeletes(ydoc, currentUser?._id, setDeletedFrameIds) : undefined),
    [ydoc, currentUser?._id],
  );

  // --- One-time pid backfill ---
  // `backfillStatePids` reads the framework from the Y.Doc; `activeProjection`
  // is a dependency so this re-runs once states hydrate.
  const backfilledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    if (backfilledRef.current === ydocProjectId) return;
    if (backfillStatePids(ydoc, 'backfill-pids')) backfilledRef.current = ydocProjectId;
  }, [ydoc, ydocProjectId, activeProjection]);

  // --- One-time transition-attribute migration: ensure each transition has `data-transition` in JSX ---
  const transitionMigratedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    if (transitionMigratedRef.current === ydocProjectId) return;
    if (backfilledRef.current !== ydocProjectId) return; // pids must be present first
    const transitions = getTransitions(ydoc);
    // includes-trash: only asks whether the document has loaded.
    if (getStates(ydoc).length === 0) return;
    transitionMigratedRef.current = ydocProjectId;

    const isVue = (activeProjection?.framework ?? 'react') === 'vue';
    const astParseTransitionProps = isVue ? vueParseTransitionProps : parseTransitionProps;
    const astGetTriggerPid = isVue ? vueGetTriggerPid : getTriggerPid;
    const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid;

    ydoc.transact(() => {
      for (let i = 0; i < transitions.length; i++) {
        const tMap = transitions.get(i);
        const transitionId = tMap.get('id') as string;
        const fromStateId = tMap.get('fromStateId') as string;
        const fromElementPid = tMap.get('fromElementPid') as string | undefined;

        const stateMap = findStateMap(ydoc, fromStateId);
        if (!stateMap) continue;
        const text = stateMap.get('code') as Y.Text | undefined;
        if (!text) continue;
        const code = text.toString();
        if (!code) continue;

        // If the attribute already exists somewhere, trust it as the pid.
        const existing = astParseTransitionProps(code).find((p) => p.transitionId === transitionId);
        if (existing) {
          if (fromElementPid !== existing.pid) tMap.set('fromElementPid', existing.pid);
          continue;
        }

        // Default to the first interactive trigger element, falling back to outermost.
        const transitionLabel = tMap.get('label') as string | undefined;
        const pid = fromElementPid ?? astGetTriggerPid(code, transitionLabel);
        if (!pid) continue;
        const next = astUpdateElementPropByPid(code, pid, 'data-transition', transitionId);
        if (next && next !== code) applyTextDiff(text, next);
        if (fromElementPid === undefined) {
          // Leave fromElementPid undefined; the attribute is now visible in
          // code and the existing-attribute check above will adopt this pid on
          // the next reconciliation pass.
        }
      }
    }, 'transition-migrate');
  }, [ydoc, ydocProjectId, activeProjection]);

  // --- One-time legacy `canvasElements` -> `states` migration ---
  // Moves old free-floating drafts into `states` (preserving ids for anchored
  // comments) and clears the legacy array. Non-tracked origin so it isn't undoable.
  const canvasFoldMigratedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    if (canvasFoldMigratedRef.current === ydocProjectId) return;
    // includes-trash: only asks whether the document has loaded, then adds to it.
    const states = getStates(ydoc);
    if (states.length === 0) return; // wait for hydration
    canvasFoldMigratedRef.current = ydocProjectId;
    const canvasEls = getCanvasElements(ydoc);
    if (canvasEls.length === 0) return; // no legacy drafts

    ydoc.transact(() => {
      for (const m of canvasEls.toArray()) {
        const id = m.get('id') as string;
        if (!id) continue;
        const codeText = m.get('code') as Y.Text | undefined;
        states.push([
          stateMapFromPlain(legacyDraftToState({
            id,
            slug: m.get('slug') as string | undefined,
            x: (m.get('x') as number | undefined) ?? 0,
            y: (m.get('y') as number | undefined) ?? 0,
            width: m.get('width') as number | undefined,
            height: m.get('height') as number | undefined,
            code: codeText?.toString() ?? '',
            order: (m.get('order') as number | undefined) ?? 0,
          })),
        ]);
      }
      canvasEls.delete(0, canvasEls.length);
    }, 'canvas-fold-migrate');
  }, [ydoc, ydocProjectId, activeProjection]);

  // --- Undo manager scoped to active project's Y.Doc ---
  const undoMgr = useMemo(() => {
    if (!ydoc) return null;
    return new Y.UndoManager(
      [
        getMeta(ydoc),
        // includes-trash: Undo clears or puts back the mark.
        getStates(ydoc),
        getTransitions(ydoc),
        getSnapshots(ydoc),
        getComments(ydoc),
        getStickyNotes(ydoc),
      ],
      // Track both local editor edits and canvas edits bridged in as ORIGIN_FROM_CANVAS.
      { trackedOrigins: new Set([ORIGIN_LOCAL, ORIGIN_FROM_CANVAS]), captureTimeout: 500 },
    );
  }, [ydoc]);

  // Ref so the bridge command handler sees the latest UndoManager without re-subscribing.
  const undoMgrRef = useRef<Y.UndoManager | null>(null);
  useEffect(() => { undoMgrRef.current = undoMgr; }, [undoMgr]);

  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  useEffect(() => {
    if (!undoMgr) { setCanUndo(false); setCanRedo(false); return; }
    const update = () => {
      const cu = undoMgr.undoStack.length > 0;
      const cr = undoMgr.redoStack.length > 0;
      setCanUndo(cu);
      setCanRedo(cr);
      // Mirror stack availability to the canvas toolbar (its buttons proxy here).
      const ports = getActiveCanvasPorts();
      if (ports) {
        postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'undo-state', canUndo: cu, canRedo: cr });
      }
    };
    update();
    undoMgr.on('stack-item-added', update);
    undoMgr.on('stack-item-popped', update);
    return () => {
      undoMgr.off('stack-item-added', update);
      undoMgr.off('stack-item-popped', update);
      undoMgr.destroy();
    };
  }, [undoMgr]);

  // Inbound undo/redo from the canvas (which proxies to this UndoManager).
  useEffect(() => {
    let stopInbound: (() => void) | null = null;
    const unsub = subscribeCanvasPorts((ports) => {
      stopInbound?.();
      stopInbound = null;
      if (!ports) return;
      // Sync undo state on (re)handshake.
      const mgr = undoMgrRef.current;
      postOnPort<CommandPortMessage>(ports.commandPort, {
        kind: 'undo-state',
        canUndo: !!mgr && mgr.undoStack.length > 0,
        canRedo: !!mgr && mgr.redoStack.length > 0,
      });
      stopInbound = onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
        if (msg.kind === 'undo') {
          undoMgrRef.current?.undo();
        } else if (msg.kind === 'redo') {
          undoMgrRef.current?.redo();
        }
      });
    });
    return () => {
      stopInbound?.();
      unsub();
    };
  }, []);

  // Debounced checkpoint of row metadata and summary counts (statesCount/transitionsCount).
  const checkpointTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCheckpointShapeRef = useRef<string>('');
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    lastCheckpointShapeRef.current = '';
    const schedule = () => {
      if (checkpointTimerRef.current) return;
      checkpointTimerRef.current = setTimeout(() => {
        checkpointTimerRef.current = null;
        const projection = yDocToProject(ydoc);
        const shape = `${projection.states.length}:${projection.transitions.length}`;
        if (shape === lastCheckpointShapeRef.current) return;
        lastCheckpointShapeRef.current = shape;
        saveProject({ ...projection, id: ydocProjectId }).catch(console.error);
      }, 60000);
    };
    ydoc.on('update', schedule);
    return () => {
      ydoc.off('update', schedule);
      if (checkpointTimerRef.current) {
        clearTimeout(checkpointTimerRef.current);
        checkpointTimerRef.current = null;
      }
    };
  }, [ydoc, ydocProjectId]);

  // Merge Y.Doc content with row-level metadata (`slug`, `shareSlug`, `source`, etc.) from `localProjects`.
  const projects = useMemo<Project[]>(() => {
    if (!activeProjection || !activeProjectId) return localProjects;
    // Splice fetched snapshot body into `snapshots` when viewing a snapshot.
    const projection =
      activeSnapshotId && activeSnapshotBody
        ? {
            ...activeProjection,
            snapshots: (activeProjection.snapshots ?? []).map((s) =>
              s.id === activeSnapshotId ? { ...s, data: activeSnapshotBody } : s,
            ),
          }
        : activeProjection;
    return localProjects.map((p) =>
      p.id === activeProjectId
        ? {
            ...projection,
            id: p.id,
            slug: p.slug,
            shareSlug: p.shareSlug,
            source: p.source,
            prContext: p.prContext,
            componentContext: p.componentContext,
          }
        : p,
    );
  }, [localProjects, activeProjection, activeProjectId, activeSnapshotId, activeSnapshotBody]);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const isVue = (activeProject?.framework ?? 'react') === 'vue';

  // Reset activeStateId when the active project changes or its state is removed.
  useEffect(() => {
    if (activeProject && activeProject.states.length > 0) {
      if (!activeStateId) return;
      const isState = activeProject.states.some((s) => s.id === activeStateId);
      if (!isState) {
        setActiveStateId(activeProject.states[0].id);
        setActiveElementId(null);
      }
    } else if (activeProject) {
      setActiveStateId('');
      setActiveElementId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId, activeProject]);

  // --- Create / delete project ---
  const createProjectAction = (
    name: string,
    goal: string,
    designSystemId: string,
    framework: 'react' | 'vue' = 'react',
  ) => {
    if (!activeWorkspaceId) {
      console.error('Cannot create project: no active workspace');
      return;
    }
    const initialStateId = `state-${Date.now()}`;
    // Vue projects need a `<template>` starter to render on creation.
    const initialCode = framework === 'vue'
      ? '<template>\n  <div>Hello, Vue!</div>\n</template>\n'
      : '';
    const draft: Project = {
      id: '',
      slug: '',
      name,
      goal,
      description: '',
      designSystemId,
      version: 1,
      snapshots: [],
      comments: [],
      states: [{
        id: initialStateId,
        name: 'Initial State',
        nodes: [],
        code: initialCode,
      }],
      transitions: [],
      framework,
    };

    createProjectFile(draft, activeWorkspaceId)
      .then(({ id }) => {
        setActiveStateId(initialStateId);
        setActiveElementId(null);
        navigate({
          to: '/w/$workspaceId/p/$projectId',
          params: { workspaceId: activeWorkspaceId, projectId: id },
        });
      })
      .catch((err) => {
        console.error('Failed to create project:', err);
      });
  };

  // --- New-project onboarding ---

  // Next available "Untitled project" name (server resolves any race on name/slug).
  const nextUntitledName = (): string => {
    const base = 'Untitled project';
    const taken = new Set(projects.map((p) => p.name.trim()));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base} ${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  };

  const ensurePlainHtml = async (): Promise<string> => {
    if (!activeWorkspaceId) throw new Error('No active workspace');
    const { _id } = await ensurePlainHtmlMutation({ workspaceId: activeWorkspaceId });
    return _id;
  };

  // Create a blank scratch project bound to the workspace's oldest selectable
  // design system, or Plain HTML + onboarding modal if none exists.
  const createBlankScratchProject = async (): Promise<void> => {
    if (!activeWorkspaceId) throw new Error('No active workspace');
    // Query once if the subscription hasn't loaded yet so we don't treat it as empty.
    const rows =
      workspaceDesignSystems ??
      (await backend.query(api.designSystems.listSlimForWorkspace, {
        workspaceId: activeWorkspaceId,
      }));
    const existing = rows.filter(isSelectableDesignSystem);
    // Pick oldest selectable design system as workspace default.
    const inherited = existing
      .slice()
      .sort((a, b) => a._creationTime - b._creationTime)[0];
    const dsId = inherited ? inherited._id : await ensurePlainHtml();
    // Match the project framework to the inherited design system.
    const framework = inherited?.framework === 'vue' ? 'vue' : 'react';
    const initialStateId = `state-${Date.now()}`;
    const draft: Project = {
      id: '',
      slug: '',
      name: nextUntitledName(),
      goal: '',
      description: '',
      designSystemId: dsId,
      version: 1,
      snapshots: [],
      comments: [],
      states: [{ id: initialStateId, name: 'Initial State', nodes: [], code: '' }],
      transitions: [],
      framework,
    };
    const { id } = await createProjectFile(draft, activeWorkspaceId);
    // Show onboarding only when no design system was inherited; persist across reloads.
    if (!inherited) {
      try { localStorage.setItem(onboardingPendingKey(id), '1'); } catch { /* ignore */ }
      setPendingOnboardingProjectId(id);
    }
    setActiveStateId(initialStateId);
    setActiveElementId(null);
    navigate({
      to: '/w/$workspaceId/p/$projectId',
      params: { workspaceId: activeWorkspaceId, projectId: id },
    });
  };

  // Clear persisted onboarding flag once the user makes a choice.
  const dismissOnboarding = () => {
    if (activeProjectId) {
      try { localStorage.removeItem(onboardingPendingKey(activeProjectId)); } catch { /* ignore */ }
    }
    setPendingOnboardingProjectId(null);
  };

  // Re-hydrate onboarding pending flag from localStorage on project change.
  useEffect(() => {
    if (!activeProjectId) return;
    let pending = false;
    try {
      pending = localStorage.getItem(onboardingPendingKey(activeProjectId)) === '1';
    } catch { /* ignore */ }
    setPendingOnboardingProjectId((prev) =>
      pending ? activeProjectId : prev === activeProjectId ? null : prev,
    );
  }, [activeProjectId]);

  // Apply an onboarding DS choice. Same-framework swaps live; cross-framework
  // rebases the empty project server-side and reloads.
  const selectOnboardingDesignSystem = async (choice: OnboardingDsChoice): Promise<void> => {
    if (!activeProjectId || !activeWorkspaceId) return;
    const project = localProjects.find((p) => p.id === activeProjectId);
    const currentFramework = project?.framework ?? 'react';

    const { adapterId: designSystemId, framework: targetFramework } = choice;

    if (targetFramework === currentFramework) {
      updateProject({ designSystemId });
      await persistProjectDesignSystem(activeProjectId, designSystemId);
      dismissOnboarding();
      return;
    }

    // Cross-framework rebase: update row + reseed doc log, then reload.
    await rebaseProjectFramework(activeProjectId, designSystemId, targetFramework);
    dismissOnboarding();
    window.location.reload();
  };

  const duplicateProjectAction = async (
    id: string,
    name: string,
    goal: string,
  ) => {
    if (!activeWorkspaceId) {
      console.error('Cannot duplicate project: no active workspace');
      return;
    }
    await duplicateProjectFile(id, activeWorkspaceId, name, goal);
  };

  // --- Y.Doc-backed mutations ---
  // Does not gate on `isReadOnly` because `restoreSnapshot` writes from snapshot view.
  const withYDoc = useCallback(
    (fn: (ydoc: Y.Doc) => void) => {
      if (!ydoc) return;
      ydoc.transact(() => fn(ydoc), ORIGIN_LOCAL);
    },
    [ydoc],
  );

  const updateProject = (updates: Partial<Project>) => {
    withYDoc((doc) => {
      const meta = getMeta(doc);
      if (updates.name !== undefined) meta.set('name', updates.name);
      if (updates.goal !== undefined) meta.set('goal', updates.goal);
      if (updates.description !== undefined) meta.set('description', updates.description);
      if (updates.designSystemId !== undefined) meta.set('designSystemId', updates.designSystemId);
      if (updates.version !== undefined) meta.set('version', updates.version);
      if (updates.frameBackground !== undefined) meta.set('frameBackground', updates.frameBackground);
      if (updates.frameBorderColor !== undefined) meta.set('frameBorderColor', updates.frameBorderColor);
      if (updates.groupComponent !== undefined) meta.set('groupComponent', updates.groupComponent);
      if (updates.flexGroupComponent !== undefined) meta.set('flexGroupComponent', updates.flexGroupComponent);
      if (updates.textComponent !== undefined) meta.set('textComponent', updates.textComponent);
    });
  };

  const replaceProjectContent = (data: {
    states: State[];
    transitions: Transition[];
    name?: string;
    goal?: string;
    description?: string;
    designSystemId?: string;
  }) => {
    withYDoc((doc) => {
      const meta = getMeta(doc);
      if (data.name !== undefined) meta.set('name', data.name);
      if (data.goal !== undefined) meta.set('goal', data.goal);
      if (data.description !== undefined) meta.set('description', data.description);
      if (data.designSystemId !== undefined) meta.set('designSystemId', data.designSystemId);
      meta.set('version', ((meta.get('version') as number) ?? 1) + 1);

      replaceFrames(doc, data.states, data.transitions);
    });
  };

  const addState = (state: State) => {
    if (ydoc) addFramesTo(ydoc, [{ ...state, id: freeFrameId(ydoc, state.id) }]);
  };

  const updateState = (stateId: string, updates: Partial<State>) => {
    withYDoc((doc) => {
      const map = findStateMap(doc, stateId);
      if (!map) return;
      if (updates.name !== undefined) map.set('name', updates.name);
      if (updates.width !== undefined) map.set('width', updates.width);
      if (updates.height !== undefined) map.set('height', updates.height);
      if (updates.x !== undefined) map.set('x', updates.x);
      if (updates.y !== undefined) map.set('y', updates.y);
      if (updates.order !== undefined) map.set('order', updates.order);
      if (updates.code !== undefined) {
        const text = map.get('code') as Y.Text | undefined;
        if (text) applyTextDiff(text, updates.code);
      }
    });
  };

  // Commit multi-frame moves in a single Y.Doc transaction (one undo step, one update).
  const updateStatePositions = (moves: Array<{ id: string; x: number; y: number }>) => {
    withYDoc((doc) => {
      for (const { id, x, y } of moves) {
        const map = findStateMap(doc, id);
        if (!map) continue;
        map.set('x', x);
        map.set('y', y);
      }
    });
  };
  const updateStatePosition = (stateId: string, pos: { x: number; y: number }) => {
    updateStatePositions([{ id: stateId, x: pos.x, y: pos.y }]);
  };

  const updateStateCode = (stateId: string, code: string) => {
    withYDoc((doc) => {
      const stateMap = findStateMap(doc, stateId);
      if (!stateMap) return;
      const text = stateMap.get('code') as Y.Text | undefined;
      if (text) applyTextDiff(text, code);
    });
  };

  // Atomic two-frame code write for cross-frame element drag (one Y.Doc
  // transaction and one undo step). Empty source frames are allowed.
  const resolveCodeText = (doc: Y.Doc, frameId: string): Y.Text | null => {
    const stateMap = findStateMap(doc, frameId);
    if (!stateMap) return null;
    return (stateMap.get('code') as Y.Text | undefined) ?? null;
  };

  const writeFrameCode = (doc: Y.Doc, frameId: string, code: string): boolean => {
    const text = resolveCodeText(doc, frameId);
    if (!text) return false;
    applyTextDiff(text, code);
    return true;
  };

  const updateTwoStateCodes = (
    aStateId: string,
    aCode: string,
    bStateId: string,
    bCode: string,
  ) => {
    withYDoc((doc) => {
      // Write target before source for undo clarity.
      writeFrameCode(doc, bStateId, bCode);
      writeFrameCode(doc, aStateId, aCode);
    });
  };

  const removeState = (stateId: string) => {
    withYDoc((doc) => {
      const frame = findStateMap(doc, stateId);
      if (frame) trashFrame(frame, { at: Date.now() });
    });
    if (activeStateId === stateId && activeProject) {
      const remaining = activeProject.states.filter((s) => s.id !== stateId);
      setActiveStateId(remaining[0]?.id || '');
      setActiveElementId(null);
    }
  };

  const restoreFrames = (ids: string[]) => {
    withYDoc((doc) => {
      for (const frame of trashedFrames(doc)) {
        if (ids.includes(String(frame.get('id')))) restoreFrame(frame);
      }
    });
  };

  const addTransition = (transition: Transition) => {
    withYDoc((doc) => {
      const isVue = (activeProjection?.framework ?? 'react') === 'vue';
      const astGetTriggerPid = isVue ? vueGetTriggerPid : getTriggerPid;
      const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid;
      // Default trigger to first interactive element (or outermost) and write `data-transition`.
      let finalPid = transition.fromElementPid;
      const stateMap = findStateMap(doc, transition.fromStateId);
      if (stateMap) {
        const text = stateMap.get('code') as Y.Text | undefined;
        if (text) {
          const code = text.toString();
          if (!finalPid) finalPid = astGetTriggerPid(code, transition.label) ?? undefined;
          if (finalPid) {
            const next = astUpdateElementPropByPid(code, finalPid, 'data-transition', transition.id);
            if (next && next !== code) applyTextDiff(text, next);
          }
        }
      }
      getTransitions(doc).push([
        transitionMapFromPlain({ ...transition, fromElementPid: finalPid }),
      ]);
    });
  };

  const removeTransition = (transitionId: string) => {
    withYDoc((doc) => {
      const idx = findTransitionIndex(doc, transitionId);
      if (idx < 0) return;
      const tMap = getTransitions(doc).get(idx);
      const fromStateId = tMap.get('fromStateId') as string;
      const isVue = (activeProjection?.framework ?? 'react') === 'vue';
      const astParseTransitionProps = isVue ? vueParseTransitionProps : parseTransitionProps;
      const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid;
      // Strip any data-transition attribute referencing this transition from the fromState's code.
      const stateMap = findStateMap(doc, fromStateId);
      if (stateMap) {
        const text = stateMap.get('code') as Y.Text | undefined;
        if (text) {
          const code = text.toString();
          const props = astParseTransitionProps(code);
          let next = code;
          for (const p of props) {
            if (p.transitionId === transitionId) {
              const stripped = astUpdateElementPropByPid(next, p.pid, 'data-transition', null);
              if (stripped) next = stripped;
            }
          }
          if (next !== code) applyTextDiff(text, next);
        }
      }
      getTransitions(doc).delete(idx, 1);
    });
  };

  const updateTransition = (transitionId: string, updates: Partial<Transition>) => {
    withYDoc((doc) => {
      const idx = findTransitionIndex(doc, transitionId);
      if (idx < 0) return;
      const map = getTransitions(doc).get(idx);
      if (updates.label !== undefined) map.set('label', updates.label);
      if (updates.toStateId !== undefined) map.set('toStateId', updates.toStateId);
      if (updates.fromStateId !== undefined) map.set('fromStateId', updates.fromStateId);
      if (updates.fromElementPid !== undefined) map.set('fromElementPid', updates.fromElementPid);
    });
  };

  // Move a transition's `data-transition` carrier to `pid` (or outermost when null).
  const attachTransitionToElement = (transitionId: string, pid: string | null) => {
    withYDoc((doc) => {
      const idx = findTransitionIndex(doc, transitionId);
      if (idx < 0) return;
      const tMap = getTransitions(doc).get(idx);
      const fromStateId = tMap.get('fromStateId') as string;
      const stateMap = findStateMap(doc, fromStateId);
      if (!stateMap) return;
      const text = stateMap.get('code') as Y.Text | undefined;
      if (!text) return;

      const isVue = (activeProjection?.framework ?? 'react') === 'vue';
      const astParseTransitionProps = isVue ? vueParseTransitionProps : parseTransitionProps;
      const astGetOutermostPid = isVue ? vueGetOutermostPid : getOutermostPid;
      const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid;

      const code = text.toString();
      let next = code;

      for (const p of astParseTransitionProps(next)) {
        if (p.transitionId === transitionId) {
          const stripped = astUpdateElementPropByPid(next, p.pid, 'data-transition', null);
          if (stripped) next = stripped;
        }
      }

      const targetPid = pid ?? astGetOutermostPid(next);
      if (targetPid) {
        const withAttr = astUpdateElementPropByPid(next, targetPid, 'data-transition', transitionId);
        if (withAttr) next = withAttr;
      }

      if (next !== code) applyTextDiff(text, next);

      // Store undefined (== outermost) when pid is null, else store explicit pid.
      tMap.set('fromElementPid', pid ?? undefined);
    });
  };

  // No-op stubs kept for API compatibility (`State.nodes` is unused).
  const addNodeToState = (_stateId: string, _node: UINode) => {};
  const updateNodeInState = (_stateId: string, _nodeId: string, _updates: Partial<UINode>) => {};
  const removeNodeFromState = (_stateId: string, _nodeId: string) => {};

  const reorderStates = (oldIndex: number, newIndex: number) => {
    withYDoc((doc) => {
      const order = frameOrder(doc);
      if (oldIndex === newIndex) return;
      if (oldIndex < 0 || oldIndex >= order.length) return;
      if (newIndex < 0 || newIndex >= order.length) return;
      const [moved] = order.splice(oldIndex, 1);
      order.splice(newIndex > oldIndex ? newIndex - 1 : newIndex, 0, moved);
      setFrameOrder(doc, order);
    });
  };

  // Snapshot body stored in Backend (`backend/projectSnapshots.ts`).
  type SnapshotBody = {
    states: State[];
    transitions: Transition[];
    goal: string;
    description: string;
  };

  // Background upload tracked in `pendingSnapshotUploadsRef` so restore can await it.
  const uploadSnapshotBody = (
    projectId: Id<'projects'>,
    snapshotId: string,
    json: string,
    dataHash: string,
  ): void => {
    const p = (async () => {
      const url = await generateSnapshotUploadUrl({ projectId });
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json,
      });
      if (!res.ok) throw new Error(`Snapshot upload failed (${res.status})`);
      const { storageId } = (await res.json()) as { storageId: Id<'_storage'> };
      await recordSnapshotData({
        projectId,
        snapshotId,
        dataStorageId: storageId,
        dataHash,
        createdAt: Date.now(),
      });
    })().catch((err) => {
      console.error('snapshot body upload failed', snapshotId, err);
    });
    pendingSnapshotUploadsRef.current.add(p);
    void p.finally(() => pendingSnapshotUploadsRef.current.delete(p));
  };

  const flushSnapshotUploads = async (): Promise<void> => {
    await Promise.allSettled([...pendingSnapshotUploadsRef.current]);
  };

  const snapshotBodyFromDoc = (doc: Y.Doc): SnapshotBody => {
    const projection = yDocToProject(doc);
    return {
      states: projection.states,
      transitions: projection.transitions,
      goal: projection.goal,
      description: projection.description,
    };
  };

  const createSnapshot = (name?: string, description?: string) => {
    if (!ydoc) return undefined;
    const projectId = ydocProjectId;
    if (!projectId) return undefined;
    const snapshotId = `snap-${Date.now()}`;
    const json = JSON.stringify(snapshotBodyFromDoc(ydoc));
    const dataHash = hashSnapshotData(json);
    uploadSnapshotBody(projectId, snapshotId, json, dataHash);
    withYDoc((doc) => {
      const meta = getMeta(doc);
      const version = (meta.get('version') as number) ?? 1;
      getSnapshots(doc).push([
        snapshotMapFromPlain({
          id: snapshotId,
          version,
          timestamp: Date.now(),
          name,
          description,
          dataHash,
        }),
      ]);
      meta.set('version', version + 1);
    });
    return snapshotId;
  };

  // Snapshot created by an in-editor agent turn (`source: 'agent'`).
  // When `dedupe` is true, reuses the latest snapshot if its content hash matches.
  const createAgentSnapshot = (opts: {
    name?: string;
    phase: 'before' | 'after';
    dedupe?: boolean;
  }): string | undefined => {
    if (!ydoc) return undefined;
    const projectId = ydocProjectId;
    if (!projectId) return undefined;
    const json = JSON.stringify(snapshotBodyFromDoc(ydoc));
    const dataHash = hashSnapshotData(json);
    if (opts.dedupe) {
      let latest: Snapshot | null = null;
      for (const s of yDocToProject(ydoc).snapshots ?? []) {
        if (!latest || s.timestamp > latest.timestamp) latest = s;
      }
      // Compare by content hash (deriving one for legacy snapshots with inline `data`).
      const latestHash =
        latest?.dataHash ?? (latest?.data ? hashSnapshotData(JSON.stringify(latest.data)) : undefined);
      if (latest && latestHash !== undefined && latestHash === dataHash) {
        return latest.id; // reuse: no new version or upload
      }
    }
    const snapshotId = `snap-${Date.now()}`;
    uploadSnapshotBody(projectId, snapshotId, json, dataHash);
    withYDoc((doc) => {
      const meta = getMeta(doc);
      const version = (meta.get('version') as number) ?? 1;
      getSnapshots(doc).push([
        snapshotMapFromPlain({
          id: snapshotId,
          version,
          timestamp: Date.now(),
          name: opts.name,
          source: 'agent',
          agentPhase: opts.phase,
          dataHash,
        }),
      ]);
      meta.set('version', version + 1);
    });
    return snapshotId;
  };

  // `constraints` is the legacy key for `description` in older snapshots.
  type RestoreBody = Omit<SnapshotBody, 'description'> & {
    description?: string;
    constraints?: string;
  };

  const restoreSnapshot = async (snapshotId: string): Promise<void> => {
    if (!ydoc) return;
    const idx = findSnapshotIndex(ydoc, snapshotId);
    if (idx < 0) throw new Error('This restore point is no longer available.');
    let data = getSnapshots(ydoc).get(idx).get('data') as RestoreBody | undefined;
    if (data === undefined) {
      // Await in-flight uploads, then fetch externalized body from Backend.
      await flushSnapshotUploads();
      const projectId = ydocProjectId;
      if (!projectId) throw new Error('No active project to restore into.');
      const res = await backend.query(api.projectSnapshots.getData, { projectId, snapshotId });
      if (!res) throw new Error('This restore point is no longer available.');
      const blobRes = await fetch(res.url);
      if (!blobRes.ok) throw new Error('This restore point could not be loaded.');
      data = (await blobRes.json()) as RestoreBody;
    }
    if (!data) return;
    const body = data;
    withYDoc((doc) => {
      const meta = getMeta(doc);
      meta.set('goal', body.goal);
      meta.set('description', body.description ?? body.constraints ?? '');
      meta.set('version', ((meta.get('version') as number) ?? 1) + 1);

      // Fold legacy `canvasElements` from older snapshots into frames.
      const drafts = (body as { canvasElements?: LegacyCanvasElement[] }).canvasElements ?? [];
      replaceFrames(doc, [...body.states, ...drafts.map(legacyDraftToState)], body.transitions);
    });
  };

  const renameSnapshot = (snapshotId: string, name: string) => {
    withYDoc((doc) => {
      const idx = findSnapshotIndex(doc, snapshotId);
      if (idx < 0) return;
      getSnapshots(doc).get(idx).set('name', name);
    });
  };

  const deleteSnapshot = (snapshotId: string) => {
    if (activeSnapshotId === snapshotId) setActiveSnapshotId(null);
    const projectId = ydocProjectId;
    withYDoc((doc) => {
      const idx = findSnapshotIndex(doc, snapshotId);
      if (idx >= 0) getSnapshots(doc).delete(idx, 1);
      const comments = getComments(doc);
      for (let i = comments.length - 1; i >= 0; i--) {
        if (comments.get(i).get('snapshotId') === snapshotId) {
          comments.delete(i, 1);
        }
      }
    });
    // Remove externalized storage blob (no-op for legacy inline snapshots).
    if (projectId) {
      removeSnapshotData({ projectId, snapshotId }).catch((err) =>
        console.warn('removeSnapshotData failed', snapshotId, err),
      );
    }
  };

  // One-time migration: upload legacy inline snapshot `data` to `_storage`, then strip it.
  useEffect(() => {
    if (!ydoc) return;
    const projectId = ydocProjectId;
    if (!projectId) return;
    let cancelled = false;
    void (async () => {
      const snaps = getSnapshots(ydoc);
      const toMigrate: { id: string; json: string; dataHash: string }[] = [];
      for (let i = 0; i < snaps.length; i++) {
        const m = snaps.get(i);
        const inline = m.get('data');
        if (inline === undefined) continue;
        const id = m.get('id') as string;
        const json = JSON.stringify(inline);
        const dataHash = (m.get('dataHash') as string | undefined) ?? hashSnapshotData(json);
        toMigrate.push({ id, json, dataHash });
      }
      if (toMigrate.length === 0) return;
      for (const item of toMigrate) {
        if (cancelled) return;
        try {
          const url = await generateSnapshotUploadUrl({ projectId });
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: item.json,
          });
          if (!res.ok) throw new Error(`upload ${res.status}`);
          const { storageId } = (await res.json()) as { storageId: Id<'_storage'> };
          await recordSnapshotData({
            projectId,
            snapshotId: item.id,
            dataStorageId: storageId,
            dataHash: item.dataHash,
            createdAt: Date.now(),
          });
        } catch (err) {
          // Leave the inline body intact and retry on the next load.
          console.error('snapshot migration failed', item.id, err);
          continue;
        }
        if (cancelled) return;
        withYDoc((doc) => {
          const idx = findSnapshotIndex(doc, item.id);
          if (idx < 0) return;
          const m = getSnapshots(doc).get(idx);
          if (m.get('data') === undefined) return; // another client beat us
          if (m.get('dataHash') === undefined) m.set('dataHash', item.dataHash);
          m.delete('data');
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ydoc, ydocProjectId]);

  // Load body for the viewed snapshot (`/s/:snapshotId`) from inline data or Backend storage.
  useEffect(() => {
    if (!activeSnapshotId || !ydoc) {
      setActiveSnapshotBody(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const idx = findSnapshotIndex(ydoc, activeSnapshotId);
      if (idx >= 0) {
        const inline = getSnapshots(ydoc).get(idx).get('data');
        if (inline !== undefined) {
          if (!cancelled) setActiveSnapshotBody(inline as SnapshotViewBody);
          return;
        }
      }
      await flushSnapshotUploads();
      if (cancelled) return;
      const projectId = ydocProjectId;
      if (!projectId) return;
      try {
        const res = await backend.query(api.projectSnapshots.getData, {
          projectId,
          snapshotId: activeSnapshotId,
        });
        if (!res) {
          if (!cancelled) setActiveSnapshotBody(null);
          return;
        }
        const blobRes = await fetch(res.url);
        if (!blobRes.ok) throw new Error(`fetch ${blobRes.status}`);
        const body = (await blobRes.json()) as SnapshotViewBody;
        if (!cancelled) setActiveSnapshotBody(body);
      } catch (err) {
        console.error('failed to load snapshot view body', activeSnapshotId, err);
        if (!cancelled) setActiveSnapshotBody(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSnapshotId, ydoc, ydocProjectId]);

  const addComment = (commentData: Omit<Comment, 'id' | 'timestamp' | 'resolved' | 'author' | 'snapshotId'>) => {
    const authorName = currentUser?.name || currentUser?.email || 'Anonymous';
    const createdBy = currentUser?._id;
    let commentText = '';
    let parentId: string | undefined;
    const threadParticipantUserIds: Id<'users'>[] = [];
    withYDoc((doc) => {
      const newComment: Comment = {
        ...commentData,
        id: `comment-${Date.now()}`,
        timestamp: Date.now(),
        resolved: false,
        author: authorName,
        createdBy,
        snapshotId: activeSnapshotId,
        // Stamp `previewComponents` while previewing (never on Live replies).
        previewComponents:
          isPreviewing && previewComponentsInView?.length
            ? previewComponentsInView
            : undefined,
      };
      getComments(doc).push([commentMapFromPlain(newComment)]);
      commentText = newComment.text;
      parentId = newComment.parentId;
      if (parentId) {
        // Thread = root comment + all its direct replies (one-deep model).
        const comments = getComments(doc);
        const seen = new Set<string>();
        for (let i = 0; i < comments.length; i++) {
          const c = comments.get(i);
          const id = c.get('id') as string;
          const cParentId = c.get('parentId') as string | undefined;
          if (id !== parentId && cParentId !== parentId) continue;
          const cCreatedBy = c.get('createdBy') as string | undefined;
          if (!cCreatedBy || cCreatedBy === createdBy || seen.has(cCreatedBy)) continue;
          seen.add(cCreatedBy);
          threadParticipantUserIds.push(cCreatedBy as Id<'users'>);
        }
      }
    });

    const projectId = ydocProjectId;
    if (!projectId || !createdBy || !commentText.trim()) return;
    notifyCommentAction({
      projectId,
      commentText,
      parentId,
      snapshotId: activeSnapshotId,
      threadParticipantUserIds,
    }).catch((err) => {
      console.warn('notifyComment failed', err);
    });
  };

  const resolveComment = (commentId: string) => {
    withYDoc((doc) => {
      const idx = findCommentIndex(doc, commentId);
      if (idx >= 0) getComments(doc).get(idx).set('resolved', true);
    });
  };

  const addStickyNote = (note: StickyNote) => {
    const author = note.author ?? currentUser?.name ?? currentUser?.email ?? undefined;
    const withAuthor: StickyNote = { ...note, author };
    withYDoc((doc) => {
      getStickyNotes(doc).push([stickyNoteMapFromPlain(withAuthor)]);
    });
  };

  const updateStickyNote = (noteId: string, updates: Partial<StickyNote>) => {
    withYDoc((doc) => {
      const idx = findStickyNoteIndex(doc, noteId);
      if (idx < 0) return;
      const map = getStickyNotes(doc).get(idx);
      if (updates.x !== undefined) map.set('x', updates.x);
      if (updates.y !== undefined) map.set('y', updates.y);
      if (updates.width !== undefined) map.set('width', updates.width);
      if (updates.height !== undefined) map.set('height', updates.height);
      if (updates.text !== undefined) map.set('text', updates.text);
      if (updates.color !== undefined) map.set('color', updates.color);
      if (updates.author !== undefined) map.set('author', updates.author);
      if (updates.showSignature !== undefined) map.set('showSignature', updates.showSignature);
    });
  };

  const removeStickyNote = (noteId: string) => {
    withYDoc((doc) => {
      const idx = findStickyNoteIndex(doc, noteId);
      if (idx >= 0) getStickyNotes(doc).delete(idx, 1);
    });
  };

  type NewFrame = {
    id?: string;
    name?: string;
    x: number;
    y: number;
    width?: number;
    height?: number;
    code: string;
    order?: number;
  };
  const mintFrameId = () => `frame-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const nextFrameOrder = (doc: Y.Doc): number => {
    // includes-trash: a restored frame keeps its layer.
    const orders = getStates(doc).map((m) => (m.get('order') as number | undefined) ?? 0);
    return orders.length > 0 ? Math.max(0, ...orders) + 1 : 0;
  };
  const newFrameToState = (doc: Y.Doc, f: NewFrame): State => ({
    id: f.id ?? mintFrameId(),
    name: f.name ?? 'Frame',
    nodes: [],
    code: f.code,
    width: f.width,
    height: f.height,
    x: f.x,
    y: f.y,
    order: f.order ?? nextFrameOrder(doc),
  });
  const addFrame = (frame: NewFrame) => {
    if (ydoc) addFramesTo(ydoc, [newFrameToState(ydoc, frame)]);
  };
  const addFrames = (frames: NewFrame[]) => {
    if (!ydoc || frames.length === 0) return;
    const first = nextFrameOrder(ydoc);
    addFramesTo(ydoc, frames.map((f, i) => newFrameToState(ydoc, { order: first + i, ...f })));
  };

  // Create a new frame from an element dragged onto empty canvas.
  const createFrameFromElement = (
    sourceStateId: string,
    sourceElementId: string,
    x: number,
    y: number,
    mode: 'move' | 'copy',
    size?: { width: number; height: number },
  ): string | null => {
    if (!ydoc) return null;
    const sourceText = resolveCodeText(ydoc, sourceStateId);
    if (!sourceText) return null;
    const sourceCode = sourceText.toString();

    // Dispatch AST helpers by project framework (Vue must not run through Babel).
    const isVue = (activeProjection?.framework ?? 'react') === 'vue';
    const astGetElementSource = isVue ? vueGetElementSource : getElementSource;
    const astRemoveElement = isVue ? vueRemoveElement : removeElement;
    const astRegeneratePidsInCode = isVue ? vueRegeneratePidsInCode : regeneratePidsInCode;
    const astRemoveMarker = isVue ? vueRemoveMarker : removeMarker;

    const snippet = astGetElementSource(sourceCode, sourceElementId, sourceStateId);
    if (!snippet) return null;

    // Compute code transforms before opening the Y.Doc transaction.
    const newSourceCode = mode === 'move'
      ? astRemoveElement(sourceCode, sourceElementId, sourceStateId)
      : null;
    if (mode === 'move' && newSourceCode == null) return null;

    // Regenerate pids on copy; preserve on move. Strip `data-transition` since
    // the new frame is detached from the source state's flow.
    const pidsHandled = mode === 'copy' ? astRegeneratePidsInCode(snippet) : snippet;
    const codeForFrame = astRemoveMarker(pidsHandled, 'data-transition');

    const newId = mintFrameId();

    addFramesTo(
      ydoc,
      [
        newFrameToState(ydoc, {
          id: newId,
          x,
          y,
          width: size?.width,
          height: size?.height,
          code: codeForFrame,
        }),
      ],
      () => {
        if (mode === 'move' && newSourceCode != null) {
          writeFrameCode(ydoc, sourceStateId, newSourceCode);
        }
      },
    );

    return newId;
  };

  const createFramesFromElements = (
    sourceStateId: string,
    sources: Array<{
      elementId: string;
      x: number;
      y: number;
      size?: { width: number; height: number };
    }>,
    mode: 'move' | 'copy',
  ): string[] | null => {
    if (!ydoc) return null;
    if (sources.length === 0) return [];

    const sourceText = resolveCodeText(ydoc, sourceStateId);
    if (!sourceText) return null;
    const sourceCode = sourceText.toString();

    const isVue = (activeProjection?.framework ?? 'react') === 'vue';
    const astGetElementSource = isVue ? vueGetElementSource : getElementSource;
    const astRemoveElements = isVue ? vueRemoveElements : removeElements;
    const astRegeneratePidsInCode = isVue ? vueRegeneratePidsInCode : regeneratePidsInCode;
    const astRemoveMarker = isVue ? vueRemoveMarker : removeMarker;

    const snippets: string[] = [];
    for (const s of sources) {
      const snippet = astGetElementSource(sourceCode, s.elementId, sourceStateId);
      if (!snippet) return null;
      snippets.push(snippet);
    }

    const newSourceCode = mode === 'move'
      ? astRemoveElements(sourceCode, sources.map(s => s.elementId), sourceStateId)
      : null;
    if (mode === 'move' && newSourceCode == null) return null;

    const codes = snippets.map(s => {
      const handled = mode === 'copy' ? astRegeneratePidsInCode(s) : s;
      return astRemoveMarker(handled, 'data-transition');
    });

    const newIds = sources.map(() => mintFrameId());
    const first = nextFrameOrder(ydoc);
    addFramesTo(
      ydoc,
      sources.map((src, i) =>
        newFrameToState(ydoc, {
          id: newIds[i],
          x: src.x,
          y: src.y,
          width: src.size?.width,
          height: src.size?.height,
          code: codes[i],
          order: first + i,
        }),
      ),
      () => {
        if (mode === 'move' && newSourceCode != null) {
          writeFrameCode(ydoc, sourceStateId, newSourceCode);
        }
      },
    );

    return newIds;
  };

  const resolveAllComments = () => {
    withYDoc((doc) => {
      const comments = getComments(doc);
      for (let i = 0; i < comments.length; i++) {
        comments.get(i).set('resolved', true);
      }
    });
  };

  const handleUndo = useCallback(() => { undoMgr?.undo(); }, [undoMgr]);
  const handleRedo = useCallback(() => { undoMgr?.redo(); }, [undoMgr]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const isMeta = e.metaKey || e.ctrlKey;
      if (!isMeta) return;
      // Yield to native/code-editor undo while focused in an editable target.
      if (isEditableTarget(e.target)) return;
      if (e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (e.key === 'z' && e.shiftKey) {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [handleUndo, handleRedo]);

  const contextValue = useMemo<ProjectContextType>(
    () => ({
      projects,
      activeProjectId,
      activeWorkspaceId,
      activeSnapshotId,
      activeSnapshotBody,
      activeStateId,
      activeElementId,
      selectedElementIds,
      selectedStateIds,
      selectedTransitionId,
      selectedStickyNoteId,
      pickElementForTransitionId,
      pickStateForTransitionId,
      enteredContainerId,
      enteredFrameId,
      editingElementId,
      placementSnippet,
      commentPlacementMode,
      showCommentsInEdit,
      canEdit,
      isReadOnly,
      isVue,
      setActiveProjectId,
      setActiveWorkspaceId,
      setActiveSnapshotId,
      createProject: createProjectAction,
      createBlankScratchProject,
      pendingOnboardingProjectId,
      dismissOnboarding,
      selectOnboardingDesignSystem,
      duplicateProject: duplicateProjectAction,
      setActiveStateId,
      setActiveElementId,
      setSelectedElementIds,
      toggleElementSelection,
      setSelectedStateIds,
      toggleStateSelection,
      setSelectedTransitionId,
      setSelectedStickyNoteId,
      setPickElementForTransitionId,
      setPickStateForTransitionId,
      updateTransition,
      attachTransitionToElement,
      setEnteredContainerId,
      setEnteredFrameId,
      setEditingElementId,
      setPlacementSnippet,
      setCommentPlacementMode,
      setShowCommentsInEdit,
      updateProject,
      replaceProjectContent,
      addState,
      updateState,
      updateStatePosition,
      updateStatePositions,
      updateStateCode,
      updateTwoStateCodes,
      removeState,
      framesInTrash,
      deletedFrameIds,
      dismissDeletedFrames: () => setDeletedFrameIds([]),
      restoreFrames,
      addTransition,
      removeTransition,
      addNodeToState,
      updateNodeInState,
      removeNodeFromState,
      createSnapshot,
      createAgentSnapshot,
      restoreSnapshot,
      deleteSnapshot,
      renameSnapshot,
      addComment,
      resolveComment,
      resolveAllComments,
      focusedCommentTarget,
      setFocusedCommentTarget,
      addStickyNote,
      updateStickyNote,
      removeStickyNote,
      stickyPlacementMode,
      setStickyPlacementMode,
      addFrame,
      addFrames,
      createFrameFromElement,
      createFramesFromElements,
      reorderStates,
      undo: handleUndo,
      redo: handleRedo,
      canUndo,
      canRedo,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      projects,
      framesInTrash,
      deletedFrameIds,
      activeProjectId,
      activeWorkspaceId,
      activeSnapshotId,
      activeSnapshotBody,
      activeStateId,
      activeElementId,
      pendingOnboardingProjectId,
      selectedElementIds,
      selectedStateIds,
      setSelectedStateIds,
      toggleStateSelection,
      selectedTransitionId,
      selectedStickyNoteId,
      setSelectedStickyNoteId,
      pickElementForTransitionId,
      pickStateForTransitionId,
      enteredContainerId,
      enteredFrameId,
      editingElementId,
      placementSnippet,
      commentPlacementMode,
      focusedCommentTarget,
      stickyPlacementMode,
      setStickyPlacementMode,
      showCommentsInEdit,
      canEdit,
      isReadOnly,
      isVue,
      setPlacementSnippet,
      setCommentPlacementMode,
      handleUndo,
      handleRedo,
      canUndo,
      canRedo,
      ydoc,
      setActiveProjectId,
      setActiveWorkspaceId,
      setActiveSnapshotId,
    ],
  );

  const selectorStore = useProjectSelectorStore(contextValue);

  return (
    <ProjectStoreContext.Provider value={selectorStore}>
      <ProjectContext.Provider value={contextValue}>{children}</ProjectContext.Provider>
    </ProjectStoreContext.Provider>
  );
};

export const useProject = () => {
  const context = useContext(ProjectContext);
  if (!context) {
    throw new Error('useProject must be used within a ProjectProvider');
  }
  return context;
};

export function useProjectSelector<T>(
  selector: (ctx: ProjectContextType) => T,
  isEqual?: (a: T, b: T) => boolean,
): T {
  const store = useContext(ProjectStoreContext);
  if (!store) {
    throw new Error('useProjectSelector must be used within a ProjectProvider');
  }
  return useStoreProjectSelector(store, selector, isEqual);
}
