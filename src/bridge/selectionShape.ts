/**
 * Shape of selection state exchanged over the selectionPort.
 *
 * Helper to compute a cheap equality check so both sides can detect that
 * nothing changed and skip emitting or re-applying. Kept tiny and
 * dependency-free so both bundles import it.
 *
 * Echo prevention: whichever side just received a `selection-changed`
 * message records the inbound shape as its "lastSynced" snapshot. The
 * next outbound emit compares local state to lastSynced and skips the emit
 * if they are equal. This is symmetric on both sides and avoids origin
 * tagging.
 */

import type { SelectionChangedMessage } from './protocol'

export interface SelectionShape {
  activeStateId: string | null
  activeElementId: string | null
  selectedElementIds: readonly string[]
  selectedStateIds: readonly string[]
  selectedTransitionId: string | null
  selectedStickyNoteId: string | null
  enteredContainerId: string | null
  placementSnippet: string | null
  commentPlacementMode: boolean
  stickyPlacementMode: boolean
  pickElementForTransitionId: string | null
  pickStateForTransitionId: string | null
  activeSnapshotId: string | null
  /** Editor is viewing against a design-system preview (issue #164). */
  isPreviewing: boolean
}

export function selectionShapeEqual(a: SelectionShape, b: SelectionShape): boolean {
  if (a.activeStateId !== b.activeStateId) return false
  if (a.activeElementId !== b.activeElementId) return false
  if (a.selectedTransitionId !== b.selectedTransitionId) return false
  if (a.selectedStickyNoteId !== b.selectedStickyNoteId) return false
  if (a.enteredContainerId !== b.enteredContainerId) return false
  if (a.placementSnippet !== b.placementSnippet) return false
  if (a.commentPlacementMode !== b.commentPlacementMode) return false
  if (a.stickyPlacementMode !== b.stickyPlacementMode) return false
  if (a.pickElementForTransitionId !== b.pickElementForTransitionId) return false
  if (a.pickStateForTransitionId !== b.pickStateForTransitionId) return false
  if (a.activeSnapshotId !== b.activeSnapshotId) return false
  if (a.isPreviewing !== b.isPreviewing) return false
  if (a.selectedElementIds.length !== b.selectedElementIds.length) return false
  for (let i = 0; i < a.selectedElementIds.length; i++) {
    if (a.selectedElementIds[i] !== b.selectedElementIds[i]) return false
  }
  if (a.selectedStateIds.length !== b.selectedStateIds.length) return false
  for (let i = 0; i < a.selectedStateIds.length; i++) {
    if (a.selectedStateIds[i] !== b.selectedStateIds[i]) return false
  }
  return true
}

export function toSelectionMessage(shape: SelectionShape): SelectionChangedMessage {
  return {
    kind: 'selection-changed',
    activeStateId: shape.activeStateId,
    activeElementId: shape.activeElementId,
    selectedElementIds: shape.selectedElementIds,
    selectedStateIds: shape.selectedStateIds,
    selectedTransitionId: shape.selectedTransitionId,
    selectedStickyNoteId: shape.selectedStickyNoteId,
    enteredContainerId: shape.enteredContainerId,
    placementSnippet: shape.placementSnippet,
    commentPlacementMode: shape.commentPlacementMode,
    stickyPlacementMode: shape.stickyPlacementMode,
    pickElementForTransitionId: shape.pickElementForTransitionId,
    pickStateForTransitionId: shape.pickStateForTransitionId,
    activeSnapshotId: shape.activeSnapshotId,
    isPreviewing: shape.isPreviewing,
  }
}

export function fromSelectionMessage(msg: SelectionChangedMessage): SelectionShape {
  return {
    activeStateId: msg.activeStateId,
    activeElementId: msg.activeElementId,
    selectedElementIds: msg.selectedElementIds,
    selectedStateIds: msg.selectedStateIds,
    selectedTransitionId: msg.selectedTransitionId,
    selectedStickyNoteId: msg.selectedStickyNoteId,
    enteredContainerId: msg.enteredContainerId,
    placementSnippet: msg.placementSnippet,
    commentPlacementMode: msg.commentPlacementMode,
    stickyPlacementMode: msg.stickyPlacementMode,
    pickElementForTransitionId: msg.pickElementForTransitionId,
    pickStateForTransitionId: msg.pickStateForTransitionId,
    activeSnapshotId: msg.activeSnapshotId,
    isPreviewing: msg.isPreviewing ?? false,
  }
}

export const EMPTY_SELECTION_SHAPE: SelectionShape = {
  activeStateId: null,
  activeElementId: null,
  selectedElementIds: [],
  selectedStateIds: [],
  selectedTransitionId: null,
  selectedStickyNoteId: null,
  enteredContainerId: null,
  placementSnippet: null,
  commentPlacementMode: false,
  stickyPlacementMode: false,
  pickElementForTransitionId: null,
  pickStateForTransitionId: null,
  activeSnapshotId: null,
  isPreviewing: false,
}
