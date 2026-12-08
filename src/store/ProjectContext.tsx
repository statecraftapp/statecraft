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
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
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
  deleteProjectFile,
  duplicateProjectFile,
  projectMetaFromRow,
  persistProjectDesignSystem,
  rebaseProjectFramework,
} from '../services/projectPersistence';
import { useProjectYDoc } from '../collab/useProjectYDoc';
import { hashSnapshotData } from '../utils/snapshotHash';
import {
  ORIGIN_LOCAL,
  ORIGIN_FROM_CANVAS,
  commentMapFromPlain,
  findCommentIndex,
  findSnapshotIndex,
  findStateIndex,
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
} from '../collab/yjsSchema';
import { applyTextDiff } from '../collab/diffApply';
import { useWorkspaceRole, canEditRole } from '../hooks/useWorkspaceRole';
import { useDesignSystem } from './DesignSystemContext';
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility';
import {
  ensurePersistentIds as vueEnsurePersistentIds,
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
  dedupTransitionAttributes,
  ensurePersistentIds,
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
// pulling in this provider's Convex imports.
import type { ProjectContextType, OnboardingDsChoice } from './projectContextValue';


// Per-project flag (set at scratch-create, cleared on a deliberate onboarding
// choice) so the onboarding window survives refresh / back-forward / new tab
// rather than living only in in-memory React state.
const onboardingPendingKey = (projectId: string) =>
  `statecraft:onboarding-pending:${projectId}`;

const ProjectContext = createContext<ProjectContextType | undefined>(undefined);

// --- Frame unification: legacy canvas-element fold ---
// "Canvas elements" (free-floating drafts) were unified into ordinary frames
// (states). Projects/snapshots created before that carry a separate
// `canvasElements` array; these helpers fold each draft into a `State`,
// keeping its id/position/size/z-order and minting a name from its slug.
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
  // Which design systems this workspace already has, for "New project" to bind
  // to. The slim query (no YAML bodies) is already subscribed elsewhere in the
  // editor, so Convex dedupes this rather than adding a round-trip.
  const workspaceDesignSystems = useQuery(
    api.designSystems.listSlimForWorkspace,
    activeWorkspaceId ? { workspaceId: activeWorkspaceId } : 'skip',
  );
  const workspaceRole = useWorkspaceRole(activeWorkspaceId);
  const canEdit = canEditRole(workspaceRole);
  // Preview is a way of looking, so it joins the existing read-only reasons
  // rather than getting a parallel gate (issue #164, decision 6). You look at
  // what breaks and switch back. You never edit, snapshot or hand off
  // against a design-system state that doesn't exist in the repo.
  const { isPreviewing, previewComponentsInView } = useDesignSystem();
  const isReadOnly = !!activeSnapshotId || !canEdit || isPreviewing;
  const notifyCommentAction = useAction(api.comments.notifyComment);
  // Find-or-create a builtin design system in the active workspace, returning
  // its row id. Backs the frictionless onboarding flow
  // (`createBlankScratchProject` / `selectOnboardingDesignSystem`).
  const ensureBuiltinInstalledMutation = useMutation(api.designSystemGallery.ensureBuiltinInstalled);
  // One-shot: id of the just-created project whose onboarding window is pending.
  const [pendingOnboardingProjectId, setPendingOnboardingProjectId] = useState<string | null>(null);
  // Snapshot bodies live in Convex storage rather than the synced doc; see
  // convex/projectSnapshots.ts. The store uploads on create and fetches on
  // restore, and `useConvex()` serves the one-shot `getData` query.
  const convex = useConvex();
  const generateSnapshotUploadUrl = useMutation(api.projectSnapshots.generateUploadUrl);
  const recordSnapshotData = useMutation(api.projectSnapshots.record);
  const removeSnapshotData = useMutation(api.projectSnapshots.remove);
  // In-flight snapshot-body uploads. A snapshot's metadata is written to the
  // Y.Doc synchronously (so the version appears immediately and captures the
  // exact pre-edit canvas), while its body uploads in the background. Restore
  // awaits these so a just-created version is always retrievable.
  const pendingSnapshotUploadsRef = useRef<Set<Promise<unknown>>>(new Set());
  // Body of the snapshot currently being viewed (route `/s/:snapshotId`), fetched
  // from Convex since it no longer lives in the synced doc. Injected into the
  // active project's snapshot for the editor's read-only view + bridged to the
  // canvas so it can render the frozen version.
  const [activeSnapshotBody, setActiveSnapshotBody] = useState<SnapshotViewBody | null>(null);

  const remoteProjects = useQuery(
    api.projects.listForWorkspace,
    activeWorkspaceId ? { workspaceId: activeWorkspaceId } : 'skip',
  );

  // The full project body is fetched imperatively inside useProjectYDoc on
  // open (only when needed to seed). There is no reactive subscription here;
  // the Y.Doc becomes the source of truth once mounted.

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
  // Multi-frame selection for group-drag. A populated `selectedStateIds` always
  // means a group of two or more frames, and in that mode `activeStateId` is
  // cleared, so there is no single active frame and the properties panel is
  // empty. A single selection is `activeStateId` alone with `selectedStateIds`
  // empty. The effect below enforces this, so any direct `setActiveStateId` call
  // (sidebar, add-state, bridge) drops a stale group.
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
  // Figma-strict click model (canvas-side behavior; not synced via the bridge).
  // The editor never sets this; it exists for ProjectContextType completeness.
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
  // Mirrors canvas-side selection into editor state so PropertiesPanel /
  // LayersPanel reflect canvas clicks; conversely, editor-driven selection
  // changes (LayersPanel click, sidebar "pick element" actions) flow out
  // so the canvas highlights match. Echo prevention: `lastSyncedShape`
  // ref records the most recently exchanged shape; the emit effect
  // skips when the local shape already matches.
  const lastSyncedSelectionRef = useRef<SelectionShape>(EMPTY_SELECTION_SHAPE);

  // Enforce the group invariant: a single active frame and a multi-frame
  // group are mutually exclusive. Whenever a single frame becomes active
  // (via any path, including direct setActiveStateId from the sidebar or the
  // bridge), drop any stale group.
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
        // Apply via raw setters. The canvas has already run its
        // interlocks (clearing transition/sticky on element select etc.)
        // and re-running them here would clobber the canvas's intent.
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
    // Dev-only escape hatch. A global `resetApp()` is reachable by any script
    // on the page, including, pre-isolation, the JSX evaluated by react-live,
    // so we refuse to install it in production builds.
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
  const ydocProjectId =
    activeProjectId && !activeProjectId.startsWith('p-pending-')
      ? (activeProjectId as Id<'projects'>)
      : null;

  const ydoc = useProjectYDoc({
    projectId: ydocProjectId,
    seedProject: null,
  });

  const [activeProjection, setActiveProjection] = useState<Project | null>(null);
  useEffect(() => {
    if (!ydoc) { setActiveProjection(null); return; }
    const fire = () => setActiveProjection(yDocToProject(ydoc));
    fire();
    ydoc.on('update', fire);
    return () => { ydoc.off('update', fire); };
  }, [ydoc]);

  // --- One-time pid backfill: ensure every JSX element in every state has a data-pid ---
  const backfilledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    if (backfilledRef.current === ydocProjectId) return;
    const isVue = (activeProjection?.framework ?? 'react') === 'vue';
    // Wait until the doc has been seeded / hydrated, so the states array is
    // present.
    const states = getStates(ydoc);
    if (states.length === 0) return;
    backfilledRef.current = ydocProjectId;
    // Check each state's code for missing pids and rewrite Y.Text in place if
    // needed. `seen` is threaded across states so a pid appearing in more than
    // one state (from legacy duplicate pastes) is re-minted on the second and
    // later occurrences, keeping pids unique project-wide. `seenTransitions`
    // does the same for `data-transition` attributes, so only one element
    // carries a given transition and duplicates have the attribute stripped.
    //
    // Vue takes a parallel path: `vueAstUtils.ensurePersistentIds` parses with
    // @vue/compiler-dom and splices `data-pid` in by source position, which
    // preserves user formatting and avoids the React-Babel mangling that
    // previously corrupted Vue `<template>` source. Transition-attribute dedup
    // is React-only, because it cleans up legacy paste collisions in JSX-era
    // pre-pid projects; Vue projects have always had pid-aware paste, so no
    // duplicate `data-transition` attribute has ever been written on Vue
    // source.
    ydoc.transact(() => {
      const seen = new Set<string>();
      const seenTransitions = new Set<string>();
      for (let i = 0; i < states.length; i++) {
        const m = states.get(i);
        const text = m.get('code') as Y.Text | undefined;
        if (!text) continue;
        const current = text.toString();
        if (!current) continue;
        let next: string;
        if (isVue) {
          next = vueEnsurePersistentIds(current, seen);
        } else {
          const withPids = ensurePersistentIds(current, seen);
          next = dedupTransitionAttributes(withPids, seenTransitions);
        }
        if (next !== current) {
          applyTextDiff(text, next);
        }
      }
    }, 'backfill-pids');
  }, [ydoc, ydocProjectId, activeProjection]);

  // --- One-time transition-attribute migration: every transition should have
  // its `data-transition="<id>"` attribute visible in its fromState's JSX.
  // Defaults undefined `fromElementPid` to the outermost element.
  const transitionMigratedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    if (transitionMigratedRef.current === ydocProjectId) return;
    if (backfilledRef.current !== ydocProjectId) return; // pids must be present first
    const transitions = getTransitions(ydoc);
    const states = getStates(ydoc);
    if (states.length === 0) return;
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

        // Otherwise, inject it. Default pid to the first interactive element
        // (button / link / form control) rather than the outermost wrapper, so
        // a transition imported without an explicit trigger lands on the
        // control the user activates instead of the whole frame. Falls back to
        // outermost when the state has no obvious trigger.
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

  // --- One-time canvas-element → state fold (frame unification) ---
  // Former free-floating "canvas elements" (drafts / sketches) are now just
  // frames. On first load of a project that still carries a legacy
  // `canvasElements` array, move each into `states`, keeping its id (so any
  // comments anchored to it still resolve), position, size and z-order, and
  // minting a `name` from its slug. Then empty the legacy array. After this
  // runs once the canvas renders them as ordinary frames. Non-tracked origin
  // so it isn't an undo step. `getCanvasElements` reads the raw Y.Array, so
  // this keeps working after `CanvasElement` is dropped from the projection.
  const canvasFoldMigratedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ydoc || !ydocProjectId) return;
    if (canvasFoldMigratedRef.current === ydocProjectId) return;
    const states = getStates(ydoc);
    if (states.length === 0) return; // doc not hydrated yet — wait
    canvasFoldMigratedRef.current = ydocProjectId;
    const canvasEls = getCanvasElements(ydoc);
    if (canvasEls.length === 0) return; // hydrated, no legacy drafts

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
      // These are frames now, so drop the legacy array.
      canvasEls.delete(0, canvasEls.length);
    }, 'canvas-fold-migrate');
  }, [ydoc, ydocProjectId, activeProjection]);

  // --- Undo manager scoped to active project's Y.Doc ---
  const undoMgr = useMemo(() => {
    if (!ydoc) return null;
    return new Y.UndoManager(
      [
        getMeta(ydoc),
        getStates(ydoc),
        getTransitions(ydoc),
        getSnapshots(ydoc),
        getComments(ydoc),
        getStickyNotes(ydoc),
      ],
      // Single authoritative undo stack (issue #93): track local editor edits
      // and canvas edits bridged in as ORIGIN_FROM_CANVAS, so Cmd+Z reverts the
      // user's most recent edit regardless of which surface made it. REMOTE/SEED
      // stay excluded, so a peer's edits are never undone locally.
      { trackedOrigins: new Set([ORIGIN_LOCAL, ORIGIN_FROM_CANVAS]), captureTimeout: 500 },
    );
  }, [ydoc]);

  // Refs so the bridge command handler (wired once) always sees the live
  // UndoManager without re-subscribing on every change.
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

  // Inbound undo/redo from the canvas (issue #93). The canvas has no undo stack
  // of its own; its keyboard shortcut and toolbar buttons post commands here so
  // every Cmd+Z lands on this single authoritative stack. Gated on writability,
  // consistent with `withYDoc`. An undo on a read-only workspace would produce
  // a Convex write the server rejects, desyncing the editor and canvas docs.
  useEffect(() => {
    let stopInbound: (() => void) | null = null;
    const unsub = subscribeCanvasPorts((ports) => {
      stopInbound?.();
      stopInbound = null;
      if (!ports) return;
      // Re-sync stack availability on (re)handshake, e.g. after a project
      // switch reloads the canvas iframe with a fresh, empty toolbar state.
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

  // --- Checkpoint the row metadata + summary counts (debounced) ---
  // Since issue #196 the yjs log is the single source of truth for content;
  // this checkpoint keeps the `projects` row's Home-list summary counts
  // (statesCount/transitionsCount) fresh, along with the goal/description/version
  // metadata, which only reach the row through here. Keystrokes inside an existing
  // state don't change the count shape, so we skip the write on those, avoiding
  // a needless `update` over every listForWorkspace subscription on every edit.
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

  // --- Merged projects view ---
  // `activeProjection` is `yDocToProject(ydoc)`. It owns the editable doc
  // content (states, transitions, design system, etc.) but not row-level
  // metadata that lives outside the yjs doc (`id`, `slug`, `shareSlug`).
  // Preserve those from `localProjects` so the active project doesn't drop
  // them once yjs finishes hydrating; without `shareSlug` here the Toolbar
  // disables the Play button as soon as yjs lands.
  //
  // `source` / `prContext` / `componentContext` are row-level for the same
  // reason and were being dropped here. The PR badge silently vanished from
  // the active project the moment yjs hydrated, while staying correct on every
  // other card. Component editing (issue #164) makes that failure more than
  // cosmetic: the editor's component banner and the Handoff repo prefill both
  // read `componentContext` off the active project, so a field that survives
  // only until hydration never works there.
  const projects = useMemo<Project[]>(() => {
    if (!activeProjection || !activeProjectId) return localProjects;
    // Snapshot bodies live in Convex; when viewing one, splice the fetched body
    // back into its snapshot so the read-only canvas + comments panel (which
    // read `snapshot.data`) render the frozen version.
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
  // Active project's framework (fixed for its life). Exposed on the context so
  // canvas hooks don't each re-derive it from `projects.find(...)` per render.
  const isVue = (activeProject?.framework ?? 'react') === 'vue';

  // Sync activeStateId when active project changes. "Valid" now means "id
  // matches either a state or a canvas element": floating drafts share the
  // active-id slot with real states (see frameSource.ts / the edit-surface
  // unification). Without this, any yjs update (e.g. repositioning a
  // floating element) would re-derive `activeProject`, fail the "is this a
  // state id?" check, and snap back to `states[0]`.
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
    // Vue projects start with a tiny `<template>`-based starter so the new
    // empty state still shows something in the canvas after creation
    // (matches the React onboarding feel even though Vue has no equivalent
    // "type any JSX expression" affordance).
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

  // --- Frictionless new-project onboarding ---

  // Next free "Untitled project" name (suffixes 2, 3, … on collision). Derived
  // from the in-memory `projects` list, which may lag the server by a tick.
  // That is acceptable, since name + slug collisions are resolved server-side.
  const nextUntitledName = (): string => {
    const base = 'Untitled project';
    const taken = new Set(projects.map((p) => p.name.trim()));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base} ${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  };

  // Find-or-create a builtin design system in the active workspace and return
  // its Convex row id, the value projects store as `designSystemId`. Built-ins
  // are resolved by row id, not by key (issue #157), so the bare key is never a
  // valid `designSystemId`. Idempotent server-side: an unmodified clone of the
  // template is reused rather than duplicated.
  const ensureBuiltinInstalled = async (key: string): Promise<string> => {
    if (!activeWorkspaceId) throw new Error('No active workspace');
    const { _id } = await ensureBuiltinInstalledMutation({
      workspaceId: activeWorkspaceId,
      key,
    });
    return _id;
  };

  // "New project": create a blank React scratch project and open it.
  //
  // It binds to a design system the workspace already has. First use guarantees
  // one exists before Projects is reachable, so the Plain HTML fallback below is
  // now the rare path rather than the default. Minting a dated Plain HTML clone
  // on every "New project" is what turned `OnboardingDesignSystemWindow` into an
  // onboarding surface: the project was already bound to something nobody chose,
  // and the window existed to undo that. It stays as the per-project picker, but
  // only opens when we genuinely had nothing to bind to.
  //
  // Throws on failure so the caller can keep the user on the projects page.
  const createBlankScratchProject = async (): Promise<void> => {
    if (!activeWorkspaceId) throw new Error('No active workspace');
    const existing = (workspaceDesignSystems ?? []).filter(isSelectableDesignSystem);
    // Oldest first: a workspace's first design system is the one it identifies
    // with, and it stays the default as ephemerals and previews come and go.
    const inherited = existing
      .slice()
      .sort((a, b) => a._creationTime - b._creationTime)[0];
    const dsId = inherited ? inherited._id : await ensureBuiltinInstalled('plain-html');
    // The canvas runtime is framework-specific, so the project has to inherit
    // the design system's framework. Binding a React project to a Vue system
    // produces a project that cannot render.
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
    // Only ask when we had nothing to inherit. Persist the pending signal before
    // navigating so the window re-appears on refresh / new tab until a
    // deliberate choice clears it.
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

  // A deliberate onboarding choice (pick a DS, or "Start from scratch"): clear
  // the persisted pending flag so the window never returns for this project.
  const dismissOnboarding = () => {
    if (activeProjectId) {
      try { localStorage.removeItem(onboardingPendingKey(activeProjectId)); } catch { /* ignore */ }
    }
    setPendingOnboardingProjectId(null);
  };

  // Re-hydrate the pending signal from localStorage whenever the active project
  // changes (incl. on first load after a refresh / new tab), and drop a stale
  // in-memory signal if this project's flag was cleared elsewhere (e.g. another
  // tab). Keeps the onboarding window sticky until a deliberate choice.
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

  // Apply an onboarding design-system pick to the active project. Same-framework
  // picks swap live (Y.Doc meta + row column); a different-framework pick (only
  // an existing Vue design system, since all builtins are React) re-bases the
  // brand-new empty project and reloads so the framework is re-read.
  const selectOnboardingDesignSystem = async (choice: OnboardingDsChoice): Promise<void> => {
    if (!activeProjectId || !activeWorkspaceId) return;
    const project = localProjects.find((p) => p.id === activeProjectId);
    const currentFramework = project?.framework ?? 'react';

    let designSystemId: string;
    let targetFramework: 'react' | 'vue';
    if (choice.kind === 'builtin') {
      designSystemId = await ensureBuiltinInstalled(choice.key);
      targetFramework = 'react'; // every builtin is React
    } else {
      designSystemId = choice.adapterId;
      targetFramework = choice.framework;
    }

    if (targetFramework === currentFramework) {
      updateProject({ designSystemId });
      await persistProjectDesignSystem(activeProjectId, designSystemId);
      dismissOnboarding();
      return;
    }

    // Cross-framework re-base: patch row framework/DS + reseed the doc log
    // server-side from the new starter, then full-reload so `useProjectYDoc`
    // rebuilds from the reseeded log and the framework is re-read from the row.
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

  const deleteProjectAction = (id: string) => {
    deleteProjectFile(id).catch(console.error);
    setLocalProjects((prev) => prev.filter((p) => p.id !== id));
    if (activeProjectId === id && activeWorkspaceId) {
      navigate({
        to: '/w/$workspaceId',
        params: { workspaceId: activeWorkspaceId },
        replace: true,
      });
    }
  };

  // --- Y.Doc-backed mutations for the active project ---
  // Every yjs write goes through here. It does not gate on `isReadOnly`,
  // because that also covers snapshot view mode, and actions like
  // `restoreSnapshot` intentionally write from snapshot view.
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

      const states = getStates(doc);
      states.delete(0, states.length);
      for (const s of data.states) states.push([stateMapFromPlain(s)]);

      const transitions = getTransitions(doc);
      transitions.delete(0, transitions.length);
      for (const t of data.transitions) transitions.push([transitionMapFromPlain(t)]);
    });
  };

  const addState = (state: State) => {
    withYDoc((doc) => {
      getStates(doc).push([stateMapFromPlain(state)]);
    });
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

  // Commit a multi-frame move in a single y.js transaction so the whole
  // group lands as one undo step and one network update. Single-frame moves
  // delegate here.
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

  // Frame code writer. Every frame is a state now (canvas drafts were unified
  // into states), so this resolves `id` in `states`. No-op on a stale id.
  const updateStateCode = (stateId: string, code: string) => {
    withYDoc((doc) => {
      const stateMap = findStateMap(doc, stateId);
      if (!stateMap) return;
      const text = stateMap.get('code') as Y.Text | undefined;
      if (text) applyTextDiff(text, code);
    });
  };

  // Atomic two-frame code write. Used by cross-frame element drag so the
  // source removal and the target insert land as a single yjs transaction.
  // Collaborators see one combined update, undo treats it as one step, and
  // there's no intermediate state where the element exists nowhere or
  // appears in both frames.
  //
  // Empty frames are allowed (they render the "No UI defined" placeholder), so
  // dragging the last element out of a frame just leaves it empty. There is no
  // auto-delete (the old "canvas elements can't be empty" invariant is gone now
  // that drafts are ordinary frames).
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
      // Order matters for undo stack clarity: write target first (user sees
      // the element land in its new home), then write the source.
      writeFrameCode(doc, bStateId, bCode);
      writeFrameCode(doc, aStateId, aCode);
    });
  };

  const removeState = (stateId: string) => {
    withYDoc((doc) => {
      const idx = findStateIndex(doc, stateId);
      if (idx >= 0) getStates(doc).delete(idx, 1);
      const transitions = getTransitions(doc);
      for (let i = transitions.length - 1; i >= 0; i--) {
        const t = transitions.get(i);
        if (t.get('fromStateId') === stateId || t.get('toStateId') === stateId) {
          transitions.delete(i, 1);
        }
      }
    });
    if (activeStateId === stateId && activeProject) {
      const remaining = activeProject.states.filter((s) => s.id !== stateId);
      setActiveStateId(remaining[0]?.id || '');
      setActiveElementId(null);
    }
  };

  const addTransition = (transition: Transition) => {
    withYDoc((doc) => {
      const isVue = (activeProjection?.framework ?? 'react') === 'vue';
      const astGetTriggerPid = isVue ? vueGetTriggerPid : getTriggerPid;
      const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid;
      // Default fromElementPid to the first interactive element (button / link /
      // form control) of the fromState rather than the outermost wrapper, and
      // inject the data-transition prop onto it for code visibility. Falls back to
      // outermost when the state has no obvious trigger.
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

  // Move a transition's click ownership to `pid` (or, when pid === null,
  // back to the fromState's outermost element). Keeps the Y.Map's
  // fromElementPid, strips data-transition from all prior carriers, and
  // writes it onto the new carrier.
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

      // Strip the attribute from every element that currently carries this id.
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

  // The nodes[] field on State is currently unused in the codebase; keep these
  // as no-ops for API compatibility.
  const addNodeToState = (_stateId: string, _node: UINode) => {};
  const updateNodeInState = (_stateId: string, _nodeId: string, _updates: Partial<UINode>) => {};
  const removeNodeFromState = (_stateId: string, _nodeId: string) => {};

  const reorderStates = (oldIndex: number, newIndex: number) => {
    withYDoc((doc) => {
      const states = getStates(doc);
      if (oldIndex === newIndex) return;
      if (oldIndex < 0 || oldIndex >= states.length) return;
      if (newIndex < 0 || newIndex >= states.length) return;
      // Moving a Y.Map within a Y.Array requires clone-then-delete, since the
      // map itself cannot be referenced twice. Clone by serializing to plain and
      // re-building. Concurrent edits to this state's code during the move
      // will be lost on the remote side; acceptable for v1.
      const moved = states.get(oldIndex);
      const plain = moved.toJSON() as {
        id: string;
        name: string;
        code?: string;
        width?: number | 'auto';
      };
      states.delete(oldIndex, 1);
      const adjusted = newIndex > oldIndex ? newIndex - 1 : newIndex;
      states.insert(adjusted, [stateMapFromPlain({
        id: plain.id,
        name: plain.name,
        nodes: [],
        code: plain.code ?? '',
        width: plain.width,
      })]);
    });
  };

  // Project copy captured for one version. Lives in Convex (`projectSnapshots`
  // + `_storage`) rather than the synced doc. See convex/projectSnapshots.ts.
  type SnapshotBody = {
    states: State[];
    transitions: Transition[];
    goal: string;
    description: string;
  };

  // Upload a snapshot body to Convex storage in the background, tracked so
  // `restore` can await it. The caller has already serialized + hashed the body
  // synchronously (capturing the exact canvas at call time), so a later edit
  // can't corrupt what gets uploaded.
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
    // Read + hash the body synchronously, then externalize it in the background.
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

  // Version created by an in-editor chat turn. Same storage as a manual
  // snapshot, tagged `source: 'agent'` + a phase so the Versions menu can mark
  // it. `dedupe` (used for the pre-turn "before" point) reuses the most recent
  // existing version when the canvas is byte-identical to it, so back-to-back
  // agent turns with no manual edits between don't mint duplicate versions.
  // The turn still gets a valid restore point, just an existing one.
  const createAgentSnapshot = (opts: {
    name?: string;
    phase: 'before' | 'after';
    dedupe?: boolean;
  }): string | undefined => {
    if (!ydoc) return undefined;
    const projectId = ydocProjectId;
    if (!projectId) return undefined;
    // Capture + hash the pre-edit canvas synchronously (see uploadSnapshotBody).
    const json = JSON.stringify(snapshotBodyFromDoc(ydoc));
    const dataHash = hashSnapshotData(json);
    if (opts.dedupe) {
      let latest: Snapshot | null = null;
      for (const s of yDocToProject(ydoc).snapshots ?? []) {
        if (!latest || s.timestamp > latest.timestamp) latest = s;
      }
      // Compare by content hash, with no body fetch needed. Legacy snapshots that
      // predate hashing still carry inline `data`, so derive their hash.
      const latestHash =
        latest?.dataHash ?? (latest?.data ? hashSnapshotData(JSON.stringify(latest.data)) : undefined);
      if (latest && latestHash !== undefined && latestHash === dataHash) {
        return latest.id; // reuse — no new version, no upload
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

  // `constraints` is the legacy key for `description`. Older snapshots taken
  // before the rename still have it, so read with fallback.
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
      // Externalized body. Make sure any in-flight upload for this id has
      // landed, then fetch it from Convex.
      await flushSnapshotUploads();
      const projectId = ydocProjectId;
      if (!projectId) throw new Error('No active project to restore into.');
      const res = await convex.query(api.projectSnapshots.getData, { projectId, snapshotId });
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

      const states = getStates(doc);
      states.delete(0, states.length);
      for (const s of body.states) states.push([stateMapFromPlain(s)]);

      const transitions = getTransitions(doc);
      transitions.delete(0, transitions.length);
      for (const t of body.transitions) transitions.push([transitionMapFromPlain(t)]);

      // Legacy snapshots stored canvas drafts in a separate array. Fold them
      // into `states` as frames (drafts are ordinary frames now).
      for (const el of (body as { canvasElements?: LegacyCanvasElement[] }).canvasElements ?? []) {
        states.push([stateMapFromPlain(legacyDraftToState(el))]);
      }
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
    // Drop the externalized body + storage blob. No-op for legacy snapshots
    // that still carry inline `data` (no Convex row exists for them).
    if (projectId) {
      removeSnapshotData({ projectId, snapshotId }).catch((err) =>
        console.warn('removeSnapshotData failed', snapshotId, err),
      );
    }
  };

  // Lazy, one-time migration of legacy in-doc snapshot bodies. Older projects
  // (and the heavily-edited one that blew past Convex's 16 MB read limit)
  // embedded each version's full project copy inline in the synced Y.Doc. On
  // load we externalize any such bodies to Convex storage, then strip the inline
  // `data`, which shrinks the doc so the next compaction collapses it. Bodies
  // are captured + uploaded before stripping, so a body is never lost.
  // Idempotent: once migrated there's no inline `data` left to find.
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
        // Body is now in Convex, so strip the inline copy from the synced doc.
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

  // Resolve the body for the snapshot being viewed (route `/s/:snapshotId`).
  // Inline for legacy snapshots; otherwise fetched from Convex. Cleared when
  // not viewing a snapshot.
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
        const res = await convex.query(api.projectSnapshots.getData, {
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
        // Commenting stays available while previewing. Reviewing a proposed
        // component change and saying "this breaks our header" is the main
        // reason Preview exists. The preview itself is session-scoped and
        // recorded nowhere, so the note has to carry its own context or it
        // reads later as feedback on the shipped design (decision 6).
        //
        // This is only ever set, never cleared. A reply added later, on Live,
        // is a reply about Live, and back-filling it from the parent would put
        // words in someone's mouth.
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

  // Frame creation. Every canvas object is a frame (a state) now, so the
  // unified create path (palette-drop on empty canvas, paste-to-canvas, and
  // the AI agent) pushes a state at an explicit position. Position/size are
  // pinned by the caller; `name` defaults when not supplied.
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
    withYDoc((doc) => {
      getStates(doc).push([stateMapFromPlain(newFrameToState(doc, frame))]);
    });
  };
  const addFrames = (frames: NewFrame[]) => {
    if (frames.length === 0) return;
    withYDoc((doc) => {
      const list = getStates(doc);
      for (const f of frames) list.push([stateMapFromPlain(newFrameToState(doc, f))]);
    });
  };

  // Drag an element out onto empty canvas → spawn a new frame holding that
  // element's source (the canvas object is a frame now, not an off-graph draft).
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

    // Statecraft is per-project single-framework, so dispatch all AST utils on
    // the project framework (Vue source must not run through Babel).
    const isVue = (activeProjection?.framework ?? 'react') === 'vue';
    const astGetElementSource = isVue ? vueGetElementSource : getElementSource;
    const astRemoveElement = isVue ? vueRemoveElement : removeElement;
    const astRegeneratePidsInCode = isVue ? vueRegeneratePidsInCode : regeneratePidsInCode;
    const astRemoveMarker = isVue ? vueRemoveMarker : removeMarker;

    const snippet = astGetElementSource(sourceCode, sourceElementId, sourceStateId);
    if (!snippet) return null;

    // Compute everything before opening the transaction so a parse failure
    // doesn't leave a half-applied yjs update.
    const newSourceCode = mode === 'move'
      ? astRemoveElement(sourceCode, sourceElementId, sourceStateId)
      : null;
    if (mode === 'move' && newSourceCode == null) return null;

    // Copy regenerates pids (the new frame gets its own identity); move
    // preserves them (anything anchored to the element follows it). A frame
    // dragged out starts off any flow, so strip data-transition. The original
    // transition row keeps its fromStateId (orphaned, visible in the list)
    // rather than silently re-targeting the new frame.
    const pidsHandled = mode === 'copy' ? astRegeneratePidsInCode(snippet) : snippet;
    const codeForFrame = astRemoveMarker(pidsHandled, 'data-transition');

    const newId = mintFrameId();

    ydoc.transact(() => {
      if (mode === 'move' && newSourceCode != null) {
        // Source frame may end up empty, which is allowed now (it renders the
        // placeholder).
        writeFrameCode(ydoc, sourceStateId, newSourceCode);
      }
      // Pin explicit width/height to match the source element's measured size,
      // so the new frame matches the drop preview (auto-fit would measure the
      // detached snippet in isolation, usually slightly different).
      getStates(ydoc).push([
        stateMapFromPlain(newFrameToState(ydoc, {
          id: newId,
          x,
          y,
          width: size?.width,
          height: size?.height,
          code: codeForFrame,
        })),
      ]);
    }, ORIGIN_LOCAL);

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

    const newIds: string[] = [];

    ydoc.transact(() => {
      if (mode === 'move' && newSourceCode != null) {
        writeFrameCode(ydoc, sourceStateId, newSourceCode);
      }
      for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        const newId = mintFrameId();
        getStates(ydoc).push([
          stateMapFromPlain(newFrameToState(ydoc, {
            id: newId,
            x: src.x,
            y: src.y,
            width: src.size?.width,
            height: src.size?.height,
            code: codes[i],
          })),
        ]);
        newIds.push(newId);
      }
    }, ORIGIN_LOCAL);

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
      // Stand down while the user is typing so Cmd+Z does native field undo
      // (and the code editor's own undo stack), not a project-level undo that
      // would silently revert a different, earlier edit.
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
      deleteProject: deleteProjectAction,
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

  return (
    <ProjectContext.Provider value={contextValue}>{children}</ProjectContext.Provider>
  );
};

export const useProject = () => {
  const context = useContext(ProjectContext);
  if (!context) {
    throw new Error('useProject must be used within a ProjectProvider');
  }
  return context;
};
