/**
 * Typed message protocol for the editor ↔ canvas bridge.
 *
 * Imported by both editor and canvas bundles (separate origins), so this module
 * must stay free of Babel / Backend / React runtime imports.
 *
 * Handshake: canvas posts `sc:canvas-ready` to `window.parent`; editor replies
 * with `sc:init` carrying five transferred MessagePorts and `projectId`, after
 * which `window.postMessage` is no longer used. `Inbound`/`Outbound` are
 * relative to the canvas side.
 */

import type { DevServerInfo } from '../types/designSystem'
import type { State, StickyNote, Transition } from '../types'

export const HANDSHAKE_READY = 'sc:canvas-ready' as const
export const HANDSHAKE_INIT = 'sc:init' as const

export interface HandshakeReadyMessage {
  type: typeof HANDSHAKE_READY
  /**
   * Unique per canvas `main.tsx` execution. Used to dedupe duplicate READYs
   * and detect fresh canvas mounts that require dropping prior ports.
   */
  instanceId: string
  /** Bundle build hash, for sanity-checking that editor and canvas are in sync. */
  buildId?: string
}

export interface HandshakeInitMessage {
  type: typeof HANDSHAKE_INIT
  projectId: string
  /** Order: doc, selection, presence, error, command. */
  ports: readonly [MessagePort, MessagePort, MessagePort, MessagePort, MessagePort]
}

// ---------------------------------------------------------------------------
// docPort — yjs CRDT update bytes flow both ways.
//
// Editor-side origin tags:
//   - 'parent' : write originated in the editor (PropertiesPanel, etc.)
//   - 'canvas' : write originated in the canvas (drag, inline edit)
//   - 'remote' : received from another collaborator via Backend
//
// Receivers apply updates with the matching ORIGIN_* symbol to avoid echo loops.
// ---------------------------------------------------------------------------

export type DocOrigin = 'parent' | 'canvas' | 'remote'

export interface DocUpdateMessage {
  kind: 'update'
  bytes: Uint8Array
  origin: DocOrigin
  /** Adds a frame that is still in Trash. Undo does not track it. See `addFramesTo`. */
  addsFrame?: boolean
}

/** Sent once after handshake to request a full state-vector dump. */
export interface DocSyncRequestMessage {
  kind: 'sync-request'
}

/** Reply to sync-request: serialized full Y.Doc snapshot. */
export interface DocSyncResponseMessage {
  kind: 'sync-response'
  bytes: Uint8Array
}

export type DocPortMessage =
  | DocUpdateMessage
  | DocSyncRequestMessage
  | DocSyncResponseMessage

// ---------------------------------------------------------------------------
// selectionPort — bidirectional.
// Both sides track the last-exchanged shape and skip emitting when equal to
// avoid echo loops.
// ---------------------------------------------------------------------------

export interface SelectionChangedMessage {
  kind: 'selection-changed'
  activeStateId: string | null
  activeElementId: string | null
  selectedElementIds: readonly string[]
  selectedStateIds: readonly string[]
  selectedTransitionId: string | null
  selectedStickyNoteId: string | null
  enteredContainerId: string | null
  /**
   * Durable placement modes synced alongside selection so one shape-compare
   * loop handles them instead of separate command-port pairs.
   */
  placementSnippet: string | null
  commentPlacementMode: boolean
  stickyPlacementMode: boolean
  pickElementForTransitionId: string | null
  pickStateForTransitionId: string | null
  /**
   * Route-driven active snapshot ID (editor -> canvas). When set, the canvas
   * renders frozen snapshot data instead of the live Y.Doc.
   */
  activeSnapshotId: string | null
  /**
   * True while viewing a design-system preview so the canvas hides editing
   * chrome that `ProjectContext.isReadOnly` would reject.
   */
  isPreviewing?: boolean
}

export interface HoverChangedMessage {
  kind: 'hover-changed'
  hoveredStateId: string | null
  hoveredElementId: string | null
}

export interface DragStateMessage {
  kind: 'drag-state'
  isDragging: boolean
  dragKind?: 'element' | 'frame' | 'canvas-element' | 'palette' | null
  sourceStateId?: string | null
}

export type SelectionPortMessage =
  | SelectionChangedMessage
  | HoverChangedMessage
  | DragStateMessage

// ---------------------------------------------------------------------------
// presencePort — bidirectional.
// parent -> canvas: peer roster + presence data (mirrors `Peer` / `PresenceData`).
// canvas -> parent: cursor updates for the editor's `usePresence` heartbeat.
// ---------------------------------------------------------------------------

export interface PresenceDataPayload {
  color: string
  activeStateId?: string
  selectedElementIds: string[]
  enteredContainerId?: string
  editingElementId?: string
  canvasCursor?: { x: number; y: number }
}

export interface PeerPayload {
  _id: string
  userId: string
  sessionId: string
  name: string
  email: string | null
  imageUrl: string | null
  data: PresenceDataPayload
  lastSeen: number
}

export interface PeersMessage {
  kind: 'peers'
  peers: readonly PeerPayload[]
}

export interface CursorUpdateMessage {
  kind: 'cursor-update'
  /** Canvas-space coordinates; `null` clears the cursor (pointer left frame). */
  cursor: { x: number; y: number } | null
}

export type PresencePortMessage = PeersMessage | CursorUpdateMessage

// ---------------------------------------------------------------------------
// errorPort — canvas -> parent.
// Runtime errors from the canvas iframe feed `stateRenderStatusReporter`.
// ---------------------------------------------------------------------------

export interface RuntimeErrorMessage {
  kind: 'runtime-error'
  stateId: string
  source: 'react' | 'vue'
  message: string
  stack?: string
  componentStack?: string
}

export interface RuntimeErrorClearedMessage {
  kind: 'runtime-error-cleared'
  stateId: string
}

export type ErrorPortMessage = RuntimeErrorMessage | RuntimeErrorClearedMessage

// ---------------------------------------------------------------------------
// commandPort — bidirectional imperative commands.
// ---------------------------------------------------------------------------

// Parent -> canvas

/**
 * Pushed when the active design system changes. Carries YAML and pre-signed
 * Backend storage URLs (the canvas has no auth) so the canvas can run
 * `resolveCustomAdapter`.
 */
export interface SetDesignSystemCommand {
  kind: 'set-design-system'
  spec: {
    id: string
    name: string
    builtinKey?: string
    framework: 'react' | 'vue'
    yaml: string
    createdAt?: number
    bundleUrls?: {
      jsUrl: string
      cssUrl: string | null
      /** Packages the bundle provides itself. See `ReactIframeLoad.ownPeers`. */
      peers?: Record<string, string>
      /** Dev servers to try in order: the user's own, then the team server's. */
      devServers?: DevServerInfo[]
    } | null
  } | null
}

export interface SetThemeModeCommand {
  kind: 'set-theme-mode'
  mode: 'light' | 'dark'
}

/** The frozen project copy a snapshot represents (see Snapshot.data). */
export interface SnapshotViewBody {
  states: State[]
  transitions: Transition[]
  goal: string
  description: string
}

/**
 * Parent -> canvas. Hands over the fetched snapshot body from Backend storage
 * so `Canvas.tsx` can render the frozen version. `body: null` clears it.
 */
export interface SetSnapshotViewBodyCommand {
  kind: 'set-snapshot-view-body'
  snapshotId: string | null
  body: SnapshotViewBody | null
}

/**
 * Pushes workspace-wide Group / Flex Group / Text component defaults to the
 * canvas, sent independently of `set-design-system` so edits propagate immediately.
 */
export interface SetGroupDefaultsCommand {
  kind: 'set-group-defaults'
  groupComponent: string | null
  flexGroupComponent: string | null
  textComponent: string | null
}

export interface ScrollToStateCommand {
  kind: 'scroll-to-state'
  stateId: string
  /** Optional zoom level while centering (1 = 100%). */
  targetScale?: number
}

/**
 * Parent -> canvas. Pans/zooms to an element by durable `pid` inside a state
 * frame and enters that frame. Falls back to centering the frame if the pid
 * isn't in the DOM.
 */
export interface ScrollToElementCommand {
  kind: 'scroll-to-element'
  stateId: string
  /** Durable `data-pid` of the element to reveal. */
  pid: string
  /** Optional zoom level while centering (1 = 100%). */
  targetScale?: number
}

export interface ZoomInCommand {
  kind: 'zoom-in'
}

export interface ZoomOutCommand {
  kind: 'zoom-out'
}

export interface ResetZoomCommand {
  kind: 'reset-zoom'
}

export interface ZoomChangedMessage {
  kind: 'zoom-changed'
  scale: number
}

/**
 * Canvas -> parent. Fires once all state frame iframes report `frame-ready`,
 * allowing the editor to hide `CanvasLoadingOverlay`.
 */
export interface CanvasReadyMessage {
  kind: 'canvas-ready'
}

/** Canvas -> parent. Per-frame ready count while frames are booting. */
export interface FrameReadyProgressMessage {
  kind: 'frame-ready-progress'
  ready: number
  total: number
}

/**
 * Canvas -> parent. Streamed during DS bundle downloads (`fetchBundleWithProgress`).
 * `total` is `Content-Length` or null for chunked responses.
 */
export interface BundleProgressMessage {
  kind: 'bundle-progress'
  loaded: number
  total: number | null
}

export interface BeginPaletteDragCommand {
  kind: 'begin-palette-drag'
  /** JSX snippet (React) or template snippet (Vue) for the dragged component. */
  snippet: string
  /** Pointer position in iframe-content coords (canvas iframe rect subtracted). */
  pointerX: number
  pointerY: number
}

export interface PaletteDragMoveCommand {
  kind: 'palette-drag-move'
  /** Iframe-content coords (host already subtracted the iframe rect). */
  pointerX: number
  pointerY: number
  /** False when the host pointer is outside the canvas iframe rect. */
  inside: boolean
}

export interface PaletteDragEndCommand {
  kind: 'palette-drag-end'
  /** false = cancelled (Escape / palette unmount mid-drag). */
  commit: boolean
}

export interface EnterPlacementModeCommand {
  kind: 'enter-placement-mode'
  snippet: string
}

export interface ExitPlacementModeCommand {
  kind: 'exit-placement-mode'
}

/** Ask the canvas whether a pid still exists in a given state's current JSX. */
export interface ValidatePidCommand {
  kind: 'validate-pid'
  requestId: string
  stateId: string
  pid: string
}

/**
 * Canvas -> parent. Ships a dropped/pasted `File` to the editor for upload to
 * `_storage`; editor replies with `image-upload-result`.
 * Structured-cloned across the port (do not pass in transfer list; Blobs throw `DataCloneError`).
 */
export interface RequestImageUploadCommand {
  kind: 'request-image-upload'
  requestId: string
  /** Structured-cloned across the port, never transferred. */
  file: File
  /** Carried explicitly because a cloned Blob may drop `.name`. */
  fileName: string
  mime: string
  /** Decoded natural dimensions, or null when the bytes couldn't be measured. */
  naturalWidth: number | null
  naturalHeight: number | null
}

/**
 * Parent -> canvas. Queries style facts inside a state frame's cross-origin
 * document:
 * - `properties`: computed values for `elementId`.
 * - `probeClasses`: computed values resolved by mounting throwaway elements
 *   with those classes inside the frame (works for Tailwind v3/v4/JIT).
 */
export interface RequestFrameStyleCommand {
  kind: 'request-frame-style'
  requestId: string
  stateId: string
  /** Per-render element id, or null to ask only about `probeClasses`. */
  elementId: string | null
  /** CSS property names (hyphenated, as `getPropertyValue` wants). */
  properties: readonly string[]
  /** Class names to resolve. Empty to skip probing entirely. */
  probeClasses: readonly string[]
}

// Canvas -> parent

export interface ValidatePidResponse {
  kind: 'validate-pid-response'
  requestId: string
  exists: boolean
}

/**
 * Canvas -> parent. Reply to `request-frame-style`.
 * `found: false` means the frame or element wasn't in the DOM (e.g. mid-render
 * or selection changed); callers must not treat empty `computed` as no styles.
 */
export interface FrameStyleResultMessage {
  kind: 'frame-style-result'
  requestId: string
  /** False when the frame or the element couldn't be resolved. */
  found: boolean
  /** cssName -> computed value. Empty when `found` is false. */
  computed: Record<string, string>
  /** className -> { cssName: value }. Absent classes have no matching stylesheet rule. */
  probed: Record<string, Record<string, string>>
}

/**
 * Parent -> canvas. Result of a `request-image-upload`. `snippet` is a
 * ready-to-insert `<img>` (framework-aware) with the stable serving URL baked
 * in; `error` is a human-readable message on failure. Exactly one is non-null.
 */
export interface ImageUploadResultCommand {
  kind: 'image-upload-result'
  requestId: string
  snippet: string | null
  error: string | null
}

/**
 * Canvas -> parent. Forwards comment creation to the editor so author identity,
 * Y.Doc write, and Backend notifications run with auth.
 */
export interface RequestAddCommentCommand {
  kind: 'request-add-comment'
  text: string
  targetType: 'project' | 'state' | 'element'
  /** The element's persistent `data-pid`, for element targets. */
  targetId?: string
  stateId?: string
  /** Set when this is a reply to an existing root comment. */
  parentId?: string
}

/**
 * Canvas -> parent. Forwards sticky note creation so the editor stamps the
 * author. Canvas mints the ID beforehand to select/focus the note immediately.
 */
export interface RequestAddStickyCommand {
  kind: 'request-add-sticky'
  note: Omit<StickyNote, 'author'>
}

export interface OpenSnapshotDialogCommand {
  kind: 'open-snapshot-dialog'
}

export interface RequestSaveNowCommand {
  kind: 'request-save-now'
}

/** Sent on handshake completion so the parent knows the canvas finished init. */
export interface BootCompleteCommand {
  kind: 'boot-complete'
}

// Undo/redo is unified on the editor's authoritative UndoManager; the canvas
// has no undo stack of its own and proxies controls to the parent.

/** Canvas -> parent: drive the editor's UndoManager. */
export interface UndoCommand {
  kind: 'undo'
}

/** Canvas -> parent: drive the editor's UndoManager. */
export interface RedoCommand {
  kind: 'redo'
}

/**
 * Canvas -> parent. Forwards `Cmd+/` from inside the canvas iframe to open
 * the editor-side shortcuts overlay.
 */
export interface ShowShortcutsCommand {
  kind: 'show-shortcuts'
}

/**
 * Parent -> canvas: editor undo-stack availability for canvas toolbar buttons.
 * Broadcast on stack changes and at handshake.
 */
export interface UndoStateMessage {
  kind: 'undo-state'
  canUndo: boolean
  canRedo: boolean
}

export type CommandPortMessage =
  | SetDesignSystemCommand
  | SetThemeModeCommand
  | SetSnapshotViewBodyCommand
  | SetGroupDefaultsCommand
  | ScrollToStateCommand
  | ScrollToElementCommand
  | BeginPaletteDragCommand
  | PaletteDragMoveCommand
  | PaletteDragEndCommand
  | EnterPlacementModeCommand
  | ExitPlacementModeCommand
  | ValidatePidCommand
  | ValidatePidResponse
  | RequestFrameStyleCommand
  | FrameStyleResultMessage
  | RequestImageUploadCommand
  | ImageUploadResultCommand
  | RequestAddCommentCommand
  | RequestAddStickyCommand
  | OpenSnapshotDialogCommand
  | RequestSaveNowCommand
  | BootCompleteCommand
  | UndoCommand
  | RedoCommand
  | ShowShortcutsCommand
  | UndoStateMessage
  | ZoomInCommand
  | ZoomOutCommand
  | ResetZoomCommand
  | ZoomChangedMessage
  | CanvasReadyMessage
  | FrameReadyProgressMessage
  | BundleProgressMessage

// Typed wrappers around MessagePort.postMessage / addEventListener('message').

export function postOnPort<M>(port: MessagePort, message: M, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    port.postMessage(message, transfer)
  } else {
    port.postMessage(message)
  }
}

export function onPortMessage<M>(
  port: MessagePort,
  handler: (message: M) => void,
): () => void {
  const wrapped = (event: MessageEvent) => {
    handler(event.data as M)
  }
  port.addEventListener('message', wrapped)
  port.start()
  return () => {
    port.removeEventListener('message', wrapped)
  }
}
