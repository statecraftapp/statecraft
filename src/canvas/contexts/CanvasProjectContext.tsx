/**
 * Canvas-side `useProject()` provider.
 *
 * Mirrors the editor's ProjectContext surface (interface lives in
 * `src/store/projectContextValue.ts`) so canvas-bundle copies of
 * frame-host components can be dropped in without per-bundle import
 * branching.
 *
 * Data sources:
 *   - Project content (states / transitions / comments / etc.) comes from
 *     the bridged Y.Doc via `useCanvasProject()`.
 *   - Ephemeral editor-style state (active element, hover, drag,
 *     placement modes, etc.) is local to the canvas iframe and backed by
 *     plain `useState`. Selection events flow back to the editor via the
 *     selection port (task #6).
 *
 * Mutation surface (phase 5d-step4): all Y.Doc-touching writes mirror the
 * editor's `ProjectContext` implementation, scoped to the canvas's local
 * doc. Updates flow back to the editor via the docPort bridge with
 * `ORIGIN_LOCAL` tagging, and the editor relays them to Convex from
 * `useProjectYDoc.attachLocalHandler`. Actions that need Convex auth
 * (project CRUD, navigation, fixtures, comment notification) stay as
 * stubs, because the editor still owns those code paths.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import type { Id } from '../../../convex/_generated/dataModel'
import type { ProjectContextType } from '../../store/projectContextValue'
import type {
  Comment,
  Project,
  State,
  StickyNote,
  Transition,
  UINode,
} from '../../types'
import { getActiveCanvasPortsCanvasSide, subscribeCanvasPortsCanvasSide } from '../../bridge/canvasBridge'
import { onPortMessage, postOnPort, type SelectionPortMessage, type CommandPortMessage, type SnapshotViewBody } from '../../bridge/protocol'
import {
  EMPTY_SELECTION_SHAPE,
  fromSelectionMessage,
  selectionShapeEqual,
  toSelectionMessage,
  type SelectionShape,
} from '../../bridge/selectionShape'
import {
  ORIGIN_LOCAL,
  findCommentIndex,
  findSnapshotIndex,
  findStateIndex,
  findStateMap,
  findStickyNoteIndex,
  findTransitionIndex,
  getComments,
  getMeta,
  getSnapshots,
  getStates,
  getStickyNotes,
  getTransitions,
  snapshotMapFromPlain,
  stateMapFromPlain,
  transitionMapFromPlain,
  yDocToProject,
} from '../../collab/yjsSchema'
import { applyTextDiff } from '../../collab/diffApply'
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
} from '../../utils/astUtils'
import { hashSnapshotData } from '../../utils/snapshotHash'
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
} from '../../utils/vueAstUtils'
import { isEditableTarget } from '../../lib/isEditableTarget'
import { useCanvasProject } from '../useCanvasProject'
import { subscribeCanvasYDoc } from '../useCanvasYDoc'

const CanvasProjectCtx = createContext<ProjectContextType | undefined>(undefined)

function editorOnlyStub(action: string): () => void {
  return () => {
    console.warn(`[canvas-project] ${action}() is editor-only — call from the parent ProjectContext`)
  }
}

export const CanvasProjectProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const bridgedProject = useCanvasProject()
  const framework = bridgedProject?.framework ?? 'react'
  const isVue = framework === 'vue'

  // Track the canvas-side Y.Doc as state so transactions can resolve to
  // the live doc and React re-renders the undo manager when it swaps.
  const [ydoc, setYDoc] = useState<Y.Doc | null>(null)
  useEffect(() => subscribeCanvasYDoc((doc) => setYDoc(doc)), [])

  // --- Ephemeral selection / hover / drag / placement state ---
  // Interlocked the same way ProjectContext does it: picking a transition
  // clears element selection, and so on. The editor's PropertiesPanel reads
  // selection state via the selection port (task #6); until that lands,
  // selection stays canvas-local.
  const [activeStateId, setActiveStateId] = useState<string>('')
  // Mirrors the editor's route-driven `activeSnapshotId`. Editor sets
  // it via the selection envelope; canvas reads it to switch the
  // dataSource in Canvas.tsx (snapshot's frozen data vs live project).
  const [activeSnapshotId, setActiveSnapshotIdState] = useState<string | null>(null)
  // Mirrors the editor's design-system preview override (issue #164). Bridged
  // rather than derived: it's editor-side session state with no other route
  // into the canvas realm.
  const [isPreviewing, setIsPreviewingState] = useState<boolean>(false)
  // Body for the snapshot being viewed, bridged from the editor (snapshot
  // bodies are externalized to Convex, which this bundle cannot read). Injected
  // into the matching snapshot so Canvas.tsx can render the frozen version.
  const [snapshotViewBody, setSnapshotViewBody] = useState<{ snapshotId: string; body: SnapshotViewBody } | null>(null)
  const [selectedElementIds, setSelectedElementIdsState] = useState<string[]>([])
  const [selectedTransitionId, setSelectedTransitionIdState] = useState<string | null>(null)
  const [selectedStickyNoteId, setSelectedStickyNoteIdState] = useState<string | null>(null)
  const [pickElementForTransitionId, setPickElementForTransitionIdState] = useState<string | null>(null)
  const [pickStateForTransitionId, setPickStateForTransitionIdState] = useState<string | null>(null)
  const [enteredContainerId, setEnteredContainerId] = useState<string | null>(null)
  // Figma-strict click model: the frame the user has "stepped into" to edit its
  // elements. null = object-level (a click selects the whole frame). Canvas-local
  // (not synced through the selection bridge).
  const [enteredFrameId, setEnteredFrameId] = useState<string | null>(null)
  const [editingElementId, setEditingElementId] = useState<string | null>(null)
  const [placementSnippet, setPlacementSnippetState] = useState<string | null>(null)
  const [commentPlacementMode, setCommentPlacementModeState] = useState(false)
  const [stickyPlacementMode, setStickyPlacementModeState] = useState(false)
  const [showCommentsInEdit, setShowCommentsInEdit] = useState(true)
  const [focusedCommentTarget, setFocusedCommentTarget] =
    useState<{ stateId: string; targetId: string } | null>(null)

  const activeElementId = selectedElementIds.length > 0
    ? selectedElementIds[selectedElementIds.length - 1]
    : null

  const setSelectedElementIds = useCallback((ids: string[]) => {
    setSelectedElementIdsState(ids)
    if (ids.length > 0) {
      setSelectedTransitionIdState(null)
      setSelectedStickyNoteIdState(null)
    }
  }, [])
  const setActiveElementId = useCallback((id: string | null) => {
    setSelectedElementIdsState(id ? [id] : [])
    if (id) {
      setSelectedTransitionIdState(null)
      setSelectedStickyNoteIdState(null)
    }
  }, [])
  const toggleElementSelection = useCallback((id: string) => {
    setSelectedElementIdsState((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
    setSelectedTransitionIdState(null)
    setSelectedStickyNoteIdState(null)
  }, [])
  // Multi-frame selection for group-drag. Mirrors the editor provider; see
  // its comment. Invariant: a populated `selectedStateIds` only means a
  // group (>= 2 frames) and clears `activeStateId`; a single selection is
  // `activeStateId` alone with an empty `selectedStateIds`.
  const [selectedStateIds, setSelectedStateIdsState] = useState<string[]>([])
  const setSelectedStateIds = useCallback((ids: string[]) => {
    if (ids.length >= 2) {
      setSelectedStateIdsState(ids)
      setActiveStateId('')
    } else {
      setSelectedStateIdsState([])
      setActiveStateId(ids[0] ?? '')
    }
    if (ids.length > 0) {
      setSelectedElementIdsState([])
      setSelectedTransitionIdState(null)
      setSelectedStickyNoteIdState(null)
    }
  }, [])
  const toggleStateSelection = useCallback((id: string) => {
    const base = selectedStateIds.length >= 2
      ? selectedStateIds
      : (activeStateId ? [activeStateId] : [])
    const next = base.includes(id) ? base.filter((x) => x !== id) : [...base, id]
    if (next.length >= 2) {
      setSelectedStateIdsState(next)
      setActiveStateId('')
    } else {
      setSelectedStateIdsState([])
      setActiveStateId(next[0] ?? '')
    }
    setSelectedElementIdsState([])
    setSelectedTransitionIdState(null)
    setSelectedStickyNoteIdState(null)
  }, [selectedStateIds, activeStateId])
  const setSelectedTransitionId = useCallback((id: string | null) => {
    setSelectedTransitionIdState(id)
    if (id) {
      setSelectedElementIdsState([])
      setSelectedStickyNoteIdState(null)
    }
  }, [])
  const setSelectedStickyNoteId = useCallback((id: string | null) => {
    setSelectedStickyNoteIdState(id)
    if (id) {
      setSelectedElementIdsState([])
      setSelectedTransitionIdState(null)
    }
  }, [])
  const setPickElementForTransitionId = useCallback((id: string | null) => {
    setPickElementForTransitionIdState(id)
    if (id) setPickStateForTransitionIdState(null)
  }, [])
  const setPickStateForTransitionId = useCallback((id: string | null) => {
    setPickStateForTransitionIdState(id)
    if (id) setPickElementForTransitionIdState(null)
  }, [])
  const setPlacementSnippet = useCallback((snippet: string | null) => {
    setPlacementSnippetState(snippet)
    if (snippet) {
      setCommentPlacementModeState(false)
      setStickyPlacementModeState(false)
    }
  }, [])
  const setCommentPlacementMode = useCallback((on: boolean) => {
    setCommentPlacementModeState(on)
    if (on) {
      setPlacementSnippetState(null)
      setStickyPlacementModeState(false)
    }
  }, [])
  const setStickyPlacementMode = useCallback((on: boolean) => {
    setStickyPlacementModeState(on)
    if (on) {
      setPlacementSnippetState(null)
      setCommentPlacementModeState(false)
    }
  }, [])

  // Reset enteredContainerId when the active frame changes (matches editor).
  useEffect(() => { setEnteredContainerId(null) }, [activeStateId, bridgedProject?.id])
  // Step out of any entered frame when the project changes. (Switching frames
  // is handled explicitly by the click handlers, not here, so entering a frame,
  // which also sets activeStateId, is not immediately undone.)
  useEffect(() => { setEnteredFrameId(null) }, [bridgedProject?.id])

  // --- Selection port (bidirectional) ---
  // Emits canvas-local selection changes to the editor (PropertiesPanel /
  // LayersPanel reflect them) and applies inbound selection changes from
  // the editor (LayersPanel click, sidebar "pick element" actions). Echo
  // prevention via shape equality with a `lastSyncedShape` ref: whichever
  // side most recently received an inbound message records its shape, and
  // the next outbound emit skips if local hasn't moved.
  const lastSyncedSelectionRef = useRef<SelectionShape>(EMPTY_SELECTION_SHAPE)

  // Enforce the group invariant (see editor provider): a single active frame
  // and a multi-frame group are mutually exclusive.
  useEffect(() => {
    if (activeStateId && selectedStateIds.length > 0) setSelectedStateIdsState([])
  }, [activeStateId, selectedStateIds.length])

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
  )

  useEffect(() => {
    let stopInbound: (() => void) | null = null
    const unsub = subscribeCanvasPortsCanvasSide((ports) => {
      stopInbound?.()
      stopInbound = null
      if (!ports) return
      stopInbound = onPortMessage<SelectionPortMessage>(ports.selectionPort, (msg) => {
        if (msg.kind !== 'selection-changed') return
        const shape = fromSelectionMessage(msg)
        lastSyncedSelectionRef.current = shape
        // Apply via raw state setters rather than the interlocked callbacks,
        // because the inbound shape already reflects the editor's
        // post-interlock state; running the canvas-side interlocks would
        // clobber transition/sticky selections the editor sent through.
        setActiveStateId(shape.activeStateId ?? '')
        setSelectedElementIdsState(shape.selectedElementIds.slice())
        setSelectedStateIdsState(shape.selectedStateIds.slice())
        setSelectedTransitionIdState(shape.selectedTransitionId)
        setSelectedStickyNoteIdState(shape.selectedStickyNoteId)
        setEnteredContainerId(shape.enteredContainerId)
        setPlacementSnippetState(shape.placementSnippet)
        setCommentPlacementModeState(shape.commentPlacementMode)
        setStickyPlacementModeState(shape.stickyPlacementMode)
        setPickElementForTransitionIdState(shape.pickElementForTransitionId)
        setPickStateForTransitionIdState(shape.pickStateForTransitionId)
        setActiveSnapshotIdState(shape.activeSnapshotId)
        setIsPreviewingState(shape.isPreviewing)
      })
    })
    return () => {
      stopInbound?.()
      unsub()
    }
  }, [])

  // Emit canvas-local selection changes to the editor. Skipped when the
  // current shape already matches what we last received from the editor
  // (i.e. this change was the inbound application of the editor's state).
  useEffect(() => {
    if (selectionShapeEqual(currentSelectionShape, lastSyncedSelectionRef.current)) return
    const ports = getActiveCanvasPortsCanvasSide()
    if (!ports) return
    lastSyncedSelectionRef.current = currentSelectionShape
    postOnPort<SelectionPortMessage>(ports.selectionPort, toSelectionMessage(currentSelectionShape))
  }, [currentSelectionShape])

  // --- One-time pid backfill (canvas-side) ---
  // Mirrors the editor's backfill: ensure every JSX element in every state
  // has a data-pid. Canvas runs it too because canvas-originated edits use
  // pids to address elements (drag, copy/paste, prop edits). Running on
  // both sides is idempotent: yjs converges, and the writes that win are
  // whichever ran first.
  const [backfilledProjectId, setBackfilledProjectId] = useState<string | null>(null)
  useEffect(() => {
    if (!ydoc || !bridgedProject?.id) return
    if (backfilledProjectId === bridgedProject.id) return
    const states = getStates(ydoc)
    if (states.length === 0) return
    setBackfilledProjectId(bridgedProject.id)
    ydoc.transact(() => {
      const seen = new Set<string>()
      const seenTransitions = new Set<string>()
      for (let i = 0; i < states.length; i++) {
        const m = states.get(i)
        const text = m.get('code') as Y.Text | undefined
        if (!text) continue
        const current = text.toString()
        if (!current) continue
        let next: string
        if (isVue) {
          next = vueEnsurePersistentIds(current, seen)
        } else {
          const withPids = ensurePersistentIds(current, seen)
          next = dedupTransitionAttributes(withPids, seenTransitions)
        }
        if (next !== current) {
          applyTextDiff(text, next)
        }
      }
    }, ORIGIN_LOCAL)
  }, [ydoc, bridgedProject?.id, backfilledProjectId, isVue])

  // --- Undo/redo proxy to the editor's authoritative stack (issue #93) ---
  // The canvas has no UndoManager of its own. A split stack made Cmd+Z "skip"
  // changes: canvas edits reach the editor as ORIGIN_FROM_CANVAS and never
  // entered the editor's stack, and vice versa. Now both surfaces' edits live
  // on one stack (the editor's). Here the toolbar buttons + keyboard shortcut
  // post undo/redo commands to the editor, and `canUndo`/`canRedo` reflect the
  // editor's stack via inbound `undo-state` broadcasts.
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)

  useEffect(() => {
    let stopInbound: (() => void) | null = null
    const unsub = subscribeCanvasPortsCanvasSide((ports) => {
      stopInbound?.()
      stopInbound = null
      if (!ports) return
      stopInbound = onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
        if (msg.kind === 'undo-state') {
          setCanUndo(msg.canUndo)
          setCanRedo(msg.canRedo)
        } else if (msg.kind === 'set-snapshot-view-body') {
          setSnapshotViewBody(
            msg.snapshotId && msg.body ? { snapshotId: msg.snapshotId, body: msg.body } : null,
          )
        }
      })
    })
    return () => {
      stopInbound?.()
      unsub()
    }
  }, [])

  const handleUndo = useCallback(() => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (ports) postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'undo' })
  }, [])
  const handleRedo = useCallback(() => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (ports) postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'redo' })
  }, [])
  // The cheat sheet lives editor-side, so like undo/redo we proxy rather than
  // handle. Without this, Cmd+/ would only work when focus happened to be on
  // editor chrome, which on a full-bleed canvas it usually is not.
  const handleShowShortcuts = useCallback(() => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (ports) postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'show-shortcuts' })
  }, [])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const isMeta = e.metaKey || e.ctrlKey
      if (!isMeta) return
      // Stand down while the user is typing (e.g. a sticky-note textarea) so
      // Cmd+Z does native field undo, not a project-level undo.
      if (isEditableTarget(e.target)) return
      if (e.key === 'z' && !e.shiftKey) {
        e.preventDefault()
        handleUndo()
      } else if (e.key === 'z' && e.shiftKey) {
        e.preventDefault()
        handleRedo()
      } else if (e.key === '/') {
        e.preventDefault()
        handleShowShortcuts()
      }
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [handleUndo, handleRedo, handleShowShortcuts])

  // --- yjs write helper ---
  // Mirrors the editor's `withYDoc`. The canvas always allows writes; any
  // server-side rejection is the parent's job.
  const withYDoc = useCallback(
    (fn: (doc: Y.Doc) => void) => {
      if (!ydoc) return
      ydoc.transact(() => fn(ydoc), ORIGIN_LOCAL)
    },
    [ydoc],
  )

  // --- Code-text resolution ---
  // Every frame is a state now (canvas drafts were unified into states), so
  // this resolves `frameId` in `states`. Mirrors the editor's `resolveCodeText`.
  const resolveCodeText = useCallback((doc: Y.Doc, frameId: string): Y.Text | null => {
    const stateMap = findStateMap(doc, frameId)
    if (!stateMap) return null
    return (stateMap.get('code') as Y.Text | undefined) ?? null
  }, [])

  // Frame code writer. Empty frames are allowed (they render a blank artboard),
  // so there is no auto-delete. Mirrors the editor's `writeFrameCode`.
  const writeFrameCode = useCallback(
    (doc: Y.Doc, frameId: string, code: string): boolean => {
      const text = resolveCodeText(doc, frameId)
      if (!text) return false
      applyTextDiff(text, code)
      return true
    },
    [resolveCodeText],
  )

  // --- Y.Doc mutating actions ---

  const updateProject = useCallback((updates: Partial<Project>) => {
    withYDoc((doc) => {
      const meta = getMeta(doc)
      if (updates.name !== undefined) meta.set('name', updates.name)
      if (updates.goal !== undefined) meta.set('goal', updates.goal)
      if (updates.description !== undefined) meta.set('description', updates.description)
      if (updates.designSystemId !== undefined) meta.set('designSystemId', updates.designSystemId)
      if (updates.version !== undefined) meta.set('version', updates.version)
      if (updates.frameBackground !== undefined) meta.set('frameBackground', updates.frameBackground)
      if (updates.frameBorderColor !== undefined) meta.set('frameBorderColor', updates.frameBorderColor)
      if (updates.groupComponent !== undefined) meta.set('groupComponent', updates.groupComponent)
      if (updates.flexGroupComponent !== undefined) meta.set('flexGroupComponent', updates.flexGroupComponent)
      if (updates.textComponent !== undefined) meta.set('textComponent', updates.textComponent)
    })
  }, [withYDoc])

  const addState = useCallback((state: State) => {
    withYDoc((doc) => {
      getStates(doc).push([stateMapFromPlain(state)])
    })
  }, [withYDoc])

  const updateState = useCallback((stateId: string, updates: Partial<State>) => {
    withYDoc((doc) => {
      const map = findStateMap(doc, stateId)
      if (!map) return
      if (updates.name !== undefined) map.set('name', updates.name)
      if (updates.width !== undefined) map.set('width', updates.width)
      if (updates.height !== undefined) map.set('height', updates.height)
      if (updates.x !== undefined) map.set('x', updates.x)
      if (updates.y !== undefined) map.set('y', updates.y)
      if (updates.order !== undefined) map.set('order', updates.order)
      if (updates.code !== undefined) {
        const text = map.get('code') as Y.Text | undefined
        if (text) applyTextDiff(text, updates.code)
      }
    })
  }, [withYDoc])

  // Commit a multi-frame move in one y.js transaction (single undo step,
  // single network update). Single-frame moves delegate here.
  const updateStatePositions = useCallback((moves: Array<{ id: string; x: number; y: number }>) => {
    withYDoc((doc) => {
      for (const { id, x, y } of moves) {
        const map = findStateMap(doc, id)
        if (!map) continue
        map.set('x', x)
        map.set('y', y)
      }
    })
  }, [withYDoc])
  const updateStatePosition = useCallback((stateId: string, pos: { x: number; y: number }) => {
    updateStatePositions([{ id: stateId, x: pos.x, y: pos.y }])
  }, [updateStatePositions])

  const updateStateCode = useCallback((stateId: string, code: string) => {
    withYDoc((doc) => {
      const stateMap = findStateMap(doc, stateId)
      if (!stateMap) return
      const text = stateMap.get('code') as Y.Text | undefined
      if (text) applyTextDiff(text, code)
    })
  }, [withYDoc])

  const updateTwoStateCodes = useCallback(
    (aStateId: string, aCode: string, bStateId: string, bCode: string) => {
      withYDoc((doc) => {
        writeFrameCode(doc, bStateId, bCode)
        writeFrameCode(doc, aStateId, aCode)
      })
    },
    [withYDoc, writeFrameCode],
  )

  const removeState = useCallback((stateId: string) => {
    withYDoc((doc) => {
      const idx = findStateIndex(doc, stateId)
      if (idx >= 0) getStates(doc).delete(idx, 1)
      const transitions = getTransitions(doc)
      for (let i = transitions.length - 1; i >= 0; i--) {
        const t = transitions.get(i)
        if (t.get('fromStateId') === stateId || t.get('toStateId') === stateId) {
          transitions.delete(i, 1)
        }
      }
    })
    if (activeStateId === stateId && bridgedProject) {
      const remaining = bridgedProject.states.filter((s) => s.id !== stateId)
      setActiveStateId(remaining[0]?.id || '')
      setActiveElementId(null)
    }
  }, [withYDoc, activeStateId, bridgedProject, setActiveElementId])

  const addTransition = useCallback((transition: Transition) => {
    withYDoc((doc) => {
      // Default the trigger to the first interactive element (button / link /
      // form control) rather than the outermost wrapper, or a click anywhere
      // in the frame fires the transition. Falls back to outermost when the
      // state has no obvious control. The user can still re-pick via
      // attachTransitionToElement.
      const astGetTriggerPid = isVue ? vueGetTriggerPid : getTriggerPid
      const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid
      let finalPid = transition.fromElementPid
      const stateMap = findStateMap(doc, transition.fromStateId)
      if (stateMap) {
        const text = stateMap.get('code') as Y.Text | undefined
        if (text) {
          const code = text.toString()
          if (!finalPid) finalPid = astGetTriggerPid(code, transition.label) ?? undefined
          if (finalPid) {
            const next = astUpdateElementPropByPid(code, finalPid, 'data-transition', transition.id)
            if (next && next !== code) applyTextDiff(text, next)
          }
        }
      }
      getTransitions(doc).push([
        transitionMapFromPlain({ ...transition, fromElementPid: finalPid }),
      ])
    })
  }, [withYDoc, isVue])

  const removeTransition = useCallback((transitionId: string) => {
    withYDoc((doc) => {
      const idx = findTransitionIndex(doc, transitionId)
      if (idx < 0) return
      const tMap = getTransitions(doc).get(idx)
      const fromStateId = tMap.get('fromStateId') as string
      const astParseTransitionProps = isVue ? vueParseTransitionProps : parseTransitionProps
      const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid
      const stateMap = findStateMap(doc, fromStateId)
      if (stateMap) {
        const text = stateMap.get('code') as Y.Text | undefined
        if (text) {
          const code = text.toString()
          const props = astParseTransitionProps(code)
          let next = code
          for (const p of props) {
            if (p.transitionId === transitionId) {
              const stripped = astUpdateElementPropByPid(next, p.pid, 'data-transition', null)
              if (stripped) next = stripped
            }
          }
          if (next !== code) applyTextDiff(text, next)
        }
      }
      getTransitions(doc).delete(idx, 1)
    })
  }, [withYDoc, isVue])

  const updateTransition = useCallback(
    (transitionId: string, updates: Partial<Transition>) => {
      withYDoc((doc) => {
        const idx = findTransitionIndex(doc, transitionId)
        if (idx < 0) return
        const map = getTransitions(doc).get(idx)
        if (updates.label !== undefined) map.set('label', updates.label)
        if (updates.toStateId !== undefined) map.set('toStateId', updates.toStateId)
        if (updates.fromStateId !== undefined) map.set('fromStateId', updates.fromStateId)
        if (updates.fromElementPid !== undefined) map.set('fromElementPid', updates.fromElementPid)
      })
    },
    [withYDoc],
  )

  const attachTransitionToElement = useCallback(
    (transitionId: string, pid: string | null) => {
      withYDoc((doc) => {
        const idx = findTransitionIndex(doc, transitionId)
        if (idx < 0) return
        const tMap = getTransitions(doc).get(idx)
        const fromStateId = tMap.get('fromStateId') as string
        const stateMap = findStateMap(doc, fromStateId)
        if (!stateMap) return
        const text = stateMap.get('code') as Y.Text | undefined
        if (!text) return

        const astParseTransitionProps = isVue ? vueParseTransitionProps : parseTransitionProps
        const astGetOutermostPid = isVue ? vueGetOutermostPid : getOutermostPid
        const astUpdateElementPropByPid = isVue ? vueUpdateElementPropByPid : updateElementPropByPid

        const code = text.toString()
        let next = code
        for (const p of astParseTransitionProps(next)) {
          if (p.transitionId === transitionId) {
            const stripped = astUpdateElementPropByPid(next, p.pid, 'data-transition', null)
            if (stripped) next = stripped
          }
        }
        const targetPid = pid ?? astGetOutermostPid(next)
        if (targetPid) {
          const withAttr = astUpdateElementPropByPid(next, targetPid, 'data-transition', transitionId)
          if (withAttr) next = withAttr
        }
        if (next !== code) applyTextDiff(text, next)
        tMap.set('fromElementPid', pid ?? undefined)
      })
    },
    [withYDoc, isVue],
  )

  // The nodes[] field on State is unused in the codebase; no-ops for API parity.
  const addNodeToState = useCallback((_stateId: string, _node: UINode) => {}, [])
  const updateNodeInState = useCallback(
    (_stateId: string, _nodeId: string, _updates: Partial<UINode>) => {},
    [],
  )
  const removeNodeFromState = useCallback((_stateId: string, _nodeId: string) => {}, [])

  const reorderStates = useCallback((oldIndex: number, newIndex: number) => {
    withYDoc((doc) => {
      const states = getStates(doc)
      if (oldIndex === newIndex) return
      if (oldIndex < 0 || oldIndex >= states.length) return
      if (newIndex < 0 || newIndex >= states.length) return
      const moved = states.get(oldIndex)
      const plain = moved.toJSON() as {
        id: string
        name: string
        code?: string
        width?: number | 'auto'
      }
      states.delete(oldIndex, 1)
      const adjusted = newIndex > oldIndex ? newIndex - 1 : newIndex
      states.insert(adjusted, [stateMapFromPlain({
        id: plain.id,
        name: plain.name,
        nodes: [],
        code: plain.code ?? '',
        width: plain.width,
      })])
    })
  }, [withYDoc])

  // --- Snapshots ---
  // Canvas can create/restore/delete snapshots that mutate the Y.Doc.
  // The "current snapshot" route mode is editor-only (URL-driven), so
  // restoring from canvas just rewrites doc state; the editor's
  // navigation stays in sync via the bridge.
  // Snapshot bodies are externalized to Convex storage by the editor
  // (store/ProjectContext), because uploading requires Convex/auth, which this
  // cross-origin canvas bundle deliberately does not have. The shared
  // ProjectContextType requires these methods, and they all mutate the shared
  // Y.Doc, so to avoid reintroducing inline-body bloat into the synced doc these
  // canvas-side copies write metadata only, with no inline `data`. In practice
  // the Versions UI + chat that call them live editor-side, so these are parity
  // placeholders; a snapshot created here would have no retrievable body.
  const createSnapshot = useCallback((name?: string, description?: string) => {
    if (!ydoc) return undefined
    const snapshotId = `snap-${Date.now()}`
    withYDoc((doc) => {
      const meta = getMeta(doc)
      const version = (meta.get('version') as number) ?? 1
      const projection = yDocToProject(doc)
      const dataHash = hashSnapshotData(
        JSON.stringify({
          states: projection.states,
          transitions: projection.transitions,
          goal: projection.goal,
          description: projection.description,
        }),
      )
      getSnapshots(doc).push([
        snapshotMapFromPlain({ id: snapshotId, version, timestamp: Date.now(), name, description, dataHash }),
      ])
      meta.set('version', version + 1)
    })
    return snapshotId
  }, [ydoc, withYDoc])

  const createAgentSnapshot = useCallback(
    (opts: { name?: string; phase: 'before' | 'after'; dedupe?: boolean }) => {
      if (!ydoc) return undefined
      let resultId: string | undefined
      withYDoc((doc) => {
        const meta = getMeta(doc)
        const version = (meta.get('version') as number) ?? 1
        const projection = yDocToProject(doc)
        const dataHash = hashSnapshotData(
          JSON.stringify({
            states: projection.states,
            transitions: projection.transitions,
            goal: projection.goal,
            description: projection.description,
          }),
        )
        if (opts.dedupe) {
          let latest: NonNullable<typeof projection.snapshots>[number] | null = null
          for (const s of projection.snapshots ?? []) {
            if (!latest || s.timestamp > latest.timestamp) latest = s
          }
          const latestHash =
            latest?.dataHash ?? (latest?.data ? hashSnapshotData(JSON.stringify(latest.data)) : undefined)
          if (latest && latestHash !== undefined && latestHash === dataHash) {
            resultId = latest.id
            return
          }
        }
        const snapshotId = `snap-${Date.now()}`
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
        ])
        meta.set('version', version + 1)
        resultId = snapshotId
      })
      return resultId
    },
    [ydoc, withYDoc],
  )

  const restoreSnapshot = useCallback(async (snapshotId: string): Promise<void> => {
    if (!ydoc) return
    const idx = findSnapshotIndex(ydoc, snapshotId)
    if (idx < 0) throw new Error('This restore point is no longer available.')
    // Canvas can only restore legacy snapshots that still carry an inline body;
    // externalized bodies live in Convex, which this bundle cannot reach. The
    // editor owns the real restore path.
    const data = getSnapshots(ydoc).get(idx).get('data') as {
      states: State[]
      transitions: Transition[]
      goal: string
      description?: string
      constraints?: string
      // Legacy snapshots stored free-floating drafts in a separate array.
      canvasElements?: Array<{
        id: string
        slug?: string
        x: number
        y: number
        width?: number
        height?: number
        code: string
        order?: number
      }>
    } | undefined
    if (!data) throw new Error('Restore this version from the editor.')
    withYDoc((doc) => {
      const meta = getMeta(doc)
      meta.set('goal', data.goal)
      meta.set('description', data.description ?? data.constraints ?? '')
      meta.set('version', ((meta.get('version') as number) ?? 1) + 1)

      const states = getStates(doc)
      states.delete(0, states.length)
      for (const s of data.states) states.push([stateMapFromPlain(s)])

      const transitions = getTransitions(doc)
      transitions.delete(0, transitions.length)
      for (const t of data.transitions) transitions.push([transitionMapFromPlain(t)])

      // Fold legacy canvas drafts into states. Every canvas object is a frame
      // now, and drafts are ordinary states.
      for (const el of data.canvasElements ?? []) {
        states.push([
          stateMapFromPlain({
            id: el.id,
            name: el.slug ?? 'Frame',
            nodes: [],
            code: el.code,
            width: el.width,
            height: el.height,
            x: el.x,
            y: el.y,
            order: el.order ?? 0,
          }),
        ])
      }
    })
  }, [ydoc, withYDoc])

  const deleteSnapshot = useCallback((snapshotId: string) => {
    withYDoc((doc) => {
      const idx = findSnapshotIndex(doc, snapshotId)
      if (idx >= 0) getSnapshots(doc).delete(idx, 1)
      const comments = getComments(doc)
      for (let i = comments.length - 1; i >= 0; i--) {
        if (comments.get(i).get('snapshotId') === snapshotId) {
          comments.delete(i, 1)
        }
      }
    })
  }, [withYDoc])

  const renameSnapshot = useCallback((snapshotId: string, name: string) => {
    withYDoc((doc) => {
      const idx = findSnapshotIndex(doc, snapshotId)
      if (idx < 0) return
      getSnapshots(doc).get(idx).set('name', name)
    })
  }, [withYDoc])

  // --- Comments ---
  // One of the two canvas writes that do not go straight into the Y.Doc (the
  // other is `addStickyNote` below, for the same reason).
  //
  // A comment carries an identity: an author name and a `createdBy` user id.
  // This bundle is cross-origin with no Convex auth, so it has neither. It
  // used to write the comment here and stamp `author: 'Anonymous'`, so every
  // comment made on the canvas was unattributed and notified nobody.
  //
  // So the content goes up the command port and the editor's own `addComment`
  // does the write, where `currentUser`, the snapshot scope, and the
  // notifyComment mutation all live. It lands back here through the doc port
  // like any other update, so there's nothing to await.
  const addComment = useCallback(
    (commentData: Omit<Comment, 'id' | 'timestamp' | 'resolved' | 'author' | 'snapshotId'>) => {
      const ports = getActiveCanvasPortsCanvasSide()
      if (!ports) return
      postOnPort<CommandPortMessage>(ports.commandPort, {
        kind: 'request-add-comment',
        text: commentData.text,
        targetType: commentData.targetType,
        targetId: commentData.targetId,
        stateId: commentData.stateId,
        parentId: commentData.parentId,
      })
    },
    [],
  )

  const resolveComment = useCallback((commentId: string) => {
    withYDoc((doc) => {
      const idx = findCommentIndex(doc, commentId)
      if (idx >= 0) getComments(doc).get(idx).set('resolved', true)
    })
  }, [withYDoc])

  const resolveAllComments = useCallback(() => {
    withYDoc((doc) => {
      const comments = getComments(doc)
      for (let i = 0; i < comments.length; i++) {
        comments.get(i).set('resolved', true)
      }
    })
  }, [withYDoc])

  // --- Sticky notes ---
  // Creation goes up the command port for the same reason comments do: a note
  // is signed by its author, and this bundle doesn't know who that is. It used
  // to write the note here with no author at all, so every sticky note was
  // unattributed and the inspector's "Show signature" checkbox was permanently
  // disabled. Update/remove carry no identity, so they stay local.
  const addStickyNote = useCallback((note: StickyNote) => {
    const ports = getActiveCanvasPortsCanvasSide()
    if (!ports) return
    postOnPort<CommandPortMessage>(ports.commandPort, { kind: 'request-add-sticky', note })
  }, [])

  const updateStickyNote = useCallback((noteId: string, updates: Partial<StickyNote>) => {
    withYDoc((doc) => {
      const idx = findStickyNoteIndex(doc, noteId)
      if (idx < 0) return
      const map = getStickyNotes(doc).get(idx)
      if (updates.x !== undefined) map.set('x', updates.x)
      if (updates.y !== undefined) map.set('y', updates.y)
      if (updates.width !== undefined) map.set('width', updates.width)
      if (updates.height !== undefined) map.set('height', updates.height)
      if (updates.text !== undefined) map.set('text', updates.text)
      if (updates.color !== undefined) map.set('color', updates.color)
      if (updates.author !== undefined) map.set('author', updates.author)
      if (updates.showSignature !== undefined) map.set('showSignature', updates.showSignature)
    })
  }, [withYDoc])

  const removeStickyNote = useCallback((noteId: string) => {
    withYDoc((doc) => {
      const idx = findStickyNoteIndex(doc, noteId)
      if (idx >= 0) getStickyNotes(doc).delete(idx, 1)
    })
  }, [withYDoc])

  // --- Frame creation (canvas drafts are ordinary frames now) ---
  // Mirrors the editor's `mintFrameId` / `nextFrameOrder` / `newFrameToState`
  // helpers and the `addFrame` / `addFrames` / `createFrameFromElement` /
  // `createFramesFromElements` write paths, scoped to the canvas-side Y.Doc.
  type NewFrame = {
    id?: string
    name?: string
    x: number
    y: number
    width?: number
    height?: number
    code: string
    order?: number
  }
  const mintFrameId = () => `frame-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const nextFrameOrder = (doc: Y.Doc): number => {
    const orders = getStates(doc).map((m) => (m.get('order') as number | undefined) ?? 0)
    return orders.length > 0 ? Math.max(0, ...orders) + 1 : 0
  }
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
  })

  const addFrame = useCallback((frame: NewFrame) => {
    withYDoc((doc) => {
      getStates(doc).push([stateMapFromPlain(newFrameToState(doc, frame))])
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withYDoc])

  const addFrames = useCallback((frames: NewFrame[]) => {
    if (frames.length === 0) return
    withYDoc((doc) => {
      const list = getStates(doc)
      for (const f of frames) list.push([stateMapFromPlain(newFrameToState(doc, f))])
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withYDoc])

  // Drag an element out onto empty canvas → spawn a new frame holding it.
  const createFrameFromElement = useCallback(
    (
      sourceStateId: string,
      sourceElementId: string,
      x: number,
      y: number,
      mode: 'move' | 'copy',
      size?: { width: number; height: number },
    ): string | null => {
      if (!ydoc) return null
      const sourceText = resolveCodeText(ydoc, sourceStateId)
      if (!sourceText) return null
      const sourceCode = sourceText.toString()

      const astGetElementSource = isVue ? vueGetElementSource : getElementSource
      const astRemoveElement = isVue ? vueRemoveElement : removeElement
      const astRegeneratePidsInCode = isVue ? vueRegeneratePidsInCode : regeneratePidsInCode
      const astRemoveMarker = isVue ? vueRemoveMarker : removeMarker

      const snippet = astGetElementSource(sourceCode, sourceElementId, sourceStateId)
      if (!snippet) return null

      const newSourceCode = mode === 'move'
        ? astRemoveElement(sourceCode, sourceElementId, sourceStateId)
        : null
      if (mode === 'move' && newSourceCode == null) return null

      const pidsHandled = mode === 'copy' ? astRegeneratePidsInCode(snippet) : snippet
      const codeForFrame = astRemoveMarker(pidsHandled, 'data-transition')

      const newId = mintFrameId()

      ydoc.transact(() => {
        if (mode === 'move' && newSourceCode != null) {
          // Source frame may end up empty — allowed now (renders placeholder).
          writeFrameCode(ydoc, sourceStateId, newSourceCode)
        }
        getStates(ydoc).push([
          stateMapFromPlain(newFrameToState(ydoc, {
            id: newId,
            x,
            y,
            width: size?.width,
            height: size?.height,
            code: codeForFrame,
          })),
        ])
      }, ORIGIN_LOCAL)

      return newId
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ydoc, isVue, resolveCodeText, writeFrameCode],
  )

  const createFramesFromElements = useCallback(
    (
      sourceStateId: string,
      sources: Array<{
        elementId: string
        x: number
        y: number
        size?: { width: number; height: number }
      }>,
      mode: 'move' | 'copy',
    ): string[] | null => {
      if (!ydoc) return null
      if (sources.length === 0) return []

      const sourceText = resolveCodeText(ydoc, sourceStateId)
      if (!sourceText) return null
      const sourceCode = sourceText.toString()

      const astGetElementSource = isVue ? vueGetElementSource : getElementSource
      const astRemoveElements = isVue ? vueRemoveElements : removeElements
      const astRegeneratePidsInCode = isVue ? vueRegeneratePidsInCode : regeneratePidsInCode
      const astRemoveMarker = isVue ? vueRemoveMarker : removeMarker

      const snippets: string[] = []
      for (const s of sources) {
        const snippet = astGetElementSource(sourceCode, s.elementId, sourceStateId)
        if (!snippet) return null
        snippets.push(snippet)
      }

      const newSourceCode = mode === 'move'
        ? astRemoveElements(sourceCode, sources.map(s => s.elementId), sourceStateId)
        : null
      if (mode === 'move' && newSourceCode == null) return null

      const codes = snippets.map(s => {
        const handled = mode === 'copy' ? astRegeneratePidsInCode(s) : s
        return astRemoveMarker(handled, 'data-transition')
      })

      const newIds: string[] = []

      ydoc.transact(() => {
        if (mode === 'move' && newSourceCode != null) {
          writeFrameCode(ydoc, sourceStateId, newSourceCode)
        }
        for (let i = 0; i < sources.length; i++) {
          const src = sources[i]
          const newId = mintFrameId()
          getStates(ydoc).push([
            stateMapFromPlain(newFrameToState(ydoc, {
              id: newId,
              x: src.x,
              y: src.y,
              width: src.size?.width,
              height: src.size?.height,
              code: codes[i],
            })),
          ])
          newIds.push(newId)
        }
      }, ORIGIN_LOCAL)

      return newIds
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ydoc, isVue, resolveCodeText, writeFrameCode],
  )

  // `replaceProjectContent` is used by AI generation (editor-only path);
  // stub it on canvas. If a future flow needs it from canvas, it can be
  // wired similarly to the editor implementation.
  const replaceProjectContent = useCallback(editorOnlyStub('replaceProjectContent'), [])

  // Body for the active snapshot view, if one was bridged for it.
  const activeSnapshotBody =
    snapshotViewBody && snapshotViewBody.snapshotId === activeSnapshotId ? snapshotViewBody.body : null

  const projects = useMemo<Project[]>(() => {
    if (!bridgedProject) return []
    // Splice the bridged body into the viewed snapshot so `Canvas.tsx`'s
    // `currentDataSource` (which reads `snapshot.data`) can render it.
    if (activeSnapshotId && activeSnapshotBody) {
      return [
        {
          ...bridgedProject,
          snapshots: (bridgedProject.snapshots ?? []).map((s) =>
            s.id === activeSnapshotId ? { ...s, data: activeSnapshotBody } : s,
          ),
        },
      ]
    }
    return [bridgedProject]
  }, [bridgedProject, activeSnapshotId, activeSnapshotBody])

  const value = useMemo<ProjectContextType>(
    () => ({
      // --- data (from bridged Y.Doc) ---
      projects,
      activeProjectId: bridgedProject?.id ?? null,
      activeWorkspaceId: null as Id<'workspaces'> | null,
      activeSnapshotId,
      activeSnapshotBody,

      // --- ephemeral state ---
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
      stickyPlacementMode,
      showCommentsInEdit,
      focusedCommentTarget,

      // --- permission gates ---
      // Snapshot view and workspace gates are editor-side concepts. We
      // derive read-only locally from `activeSnapshotId` (which is now
      // bridged) so the canvas hides action-bar / code-editor / palette
      // in snapshot mode the same way the editor's ProjectContext did
      // pre-isolation. `canEdit` stays permissive because role gating is
      // enforced upstream of writes landing in Convex.
      canEdit: true,
      isReadOnly: activeSnapshotId !== null || isPreviewing,
      isVue,

      // --- ephemeral setters ---
      setActiveStateId,
      setActiveElementId,
      setSelectedElementIds,
      setSelectedTransitionId,
      setSelectedStickyNoteId,
      setPickElementForTransitionId,
      setPickStateForTransitionId,
      setEnteredContainerId,
      setEnteredFrameId,
      setEditingElementId,
      setPlacementSnippet,
      setCommentPlacementMode,
      setStickyPlacementMode,
      setShowCommentsInEdit,
      setFocusedCommentTarget,
      toggleElementSelection,
      setSelectedStateIds,
      toggleStateSelection,

      // --- Y.Doc mutating actions ---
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
      updateTransition,
      attachTransitionToElement,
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
      addStickyNote,
      updateStickyNote,
      removeStickyNote,
      addFrame,
      addFrames,
      createFrameFromElement,
      createFramesFromElements,
      reorderStates,

      // --- editor-only stubs (Convex auth / routing) ---
      setActiveProjectId: editorOnlyStub('setActiveProjectId'),
      setActiveWorkspaceId: editorOnlyStub('setActiveWorkspaceId'),
      setActiveSnapshotId: editorOnlyStub('setActiveSnapshotId'),
      createProject: editorOnlyStub('createProject'),
      createBlankScratchProject: async () => {
        console.warn('[canvas-project] createBlankScratchProject() is editor-only — call from the parent ProjectContext')
      },
      pendingOnboardingProjectId: null,
      dismissOnboarding: editorOnlyStub('dismissOnboarding'),
      selectOnboardingDesignSystem: async () => {
        console.warn('[canvas-project] selectOnboardingDesignSystem() is editor-only — call from the parent ProjectContext')
      },
      deleteProject: editorOnlyStub('deleteProject'),
      duplicateProject: async () => {
        console.warn('[canvas-project] duplicateProject() is editor-only — call from the parent ProjectContext')
      },

      // --- history (canvas-scoped) ---
      undo: handleUndo,
      redo: handleRedo,
      canUndo,
      canRedo,
    }),
    [
      projects,
      bridgedProject?.id,
      isVue,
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
      stickyPlacementMode,
      showCommentsInEdit,
      focusedCommentTarget,
      setSelectedElementIds,
      setActiveElementId,
      setSelectedTransitionId,
      setSelectedStickyNoteId,
      setPickElementForTransitionId,
      setPickStateForTransitionId,
      setPlacementSnippet,
      setCommentPlacementMode,
      setStickyPlacementMode,
      toggleElementSelection,
      setSelectedStateIds,
      toggleStateSelection,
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
      updateTransition,
      attachTransitionToElement,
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
      addStickyNote,
      updateStickyNote,
      removeStickyNote,
      addFrame,
      addFrames,
      createFrameFromElement,
      createFramesFromElements,
      reorderStates,
      handleUndo,
      handleRedo,
      canUndo,
      canRedo,
    ],
  )

  return <CanvasProjectCtx.Provider value={value}>{children}</CanvasProjectCtx.Provider>
}

export function useProject(): ProjectContextType {
  const ctx = useContext(CanvasProjectCtx)
  if (!ctx) throw new Error('useProject must be used within CanvasProjectProvider')
  return ctx
}
