/**
 * Typed message protocol for the editor ↔ canvas bridge.
 *
 * This module is imported by both bundles (editor and canvas, on separate
 * origins) and must therefore stay free of any
 * Babel / Backend / React imports. Pure types and small primitives only.
 *
 * Lifecycle:
 *   1. Editor renders the cross-origin canvas iframe (`<CanvasIframe />`).
 *   2. Canvas boots, posts `sc:canvas-ready` to its parent window.
 *   3. Editor receives the ready signal, creates five MessageChannels, and
 *      transfers one half of each to the canvas via `sc:init`, including the
 *      project id. From that point on, all communication flows through the
 *      five ports, and `window.postMessage` is no longer used.
 *
 * Naming: `Inbound` / `Outbound` is relative to the canvas side
 * (canvas-inbound = parent-outbound, canvas-outbound = parent-inbound).
 */

// Type-only imports, erased at compile time, so this module stays free of any
// Babel / Backend / React runtime coupling.
import type { DevServerInfo } from '../types/designSystem'
import type { State, StickyNote, Transition } from '../types'

export const HANDSHAKE_READY = 'sc:canvas-ready' as const
export const HANDSHAKE_INIT = 'sc:init' as const

export interface HandshakeReadyMessage {
  type: typeof HANDSHAKE_READY
  /**
   * Unique per canvas main.tsx execution. The editor dedupes duplicate
   * READYs from the same instance (handshake race protection); a new id
   * signals the canvas is genuinely fresh and the editor should drop
   * any prior ports and re-handshake. Required.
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
// Editor-side origin tags drive the existing useProjectYDoc plumbing:
//   - 'parent'  : a write originated in the editor (PropertiesPanel, etc.)
//   - 'canvas'  : a write originated in the canvas (drag, inline edit)
//   - 'remote'  : received from another collaborator via Backend
//
// The receiving side applies the update with the matching ORIGIN_* symbol so
// its own local handlers don't re-broadcast a loop. The byte payload is
// `Y.encodeStateAsUpdate(doc)` (initial sync) or whatever local update
// emerged from `doc.on('update', …)`.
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
//
// Naturally bidirectional in practice: canvas-side clicks emit (so the
// parent's PropertiesPanel / LayersPanel reflect them), but clicks in
// LayersPanel or "pick element for transition" affordances in the
// sidebar originate parent-side and need to flow back to the canvas. The
// two sides use shape-equality (compare current to last-known-other-side)
// to avoid echo loops; whoever sends a message owns the next "we know
// the other side has this" snapshot.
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
   * Placement modes are durable state rather than transient commands. Once
   * the parent flips "comment placement on", the canvas stays in that mode
   * until the user clicks (or the parent flips it off). Carrying them in
   * the same envelope as selection lets one bidirectional shape-compare
   * sync replace what would otherwise be several command-port pairs.
   */
  placementSnippet: string | null
  commentPlacementMode: boolean
  stickyPlacementMode: boolean
  pickElementForTransitionId: string | null
  pickStateForTransitionId: string | null
  /**
   * Active snapshot id (route-driven on the editor side). When set, the
   * canvas renders the snapshot's frozen data instead of the live Y.Doc
   * projection; Canvas.tsx's `currentDataSource` switches on it.
   * Editor → canvas only in practice: the canvas cannot drive route
   * changes, but `setActiveSnapshotId` on the canvas-side useProject is
   * a no-op stub anyway, so the emit guard handles round-trips cleanly.
   */
  activeSnapshotId: string | null
  /**
   * True while the editor is viewing against a design-system preview (issue
   * #164, decision 6). The canvas cannot derive this the way it derives snapshot
   * read-only from `activeSnapshotId`, because the preview override is
   * editor-side session state that reaches the canvas no other way.
   *
   * Without it the canvas would still show the palette, action bar and code
   * editor while the editor's `ProjectContext.isReadOnly` silently refused
   * every write, leaving a surface that looks editable but is not.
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
//
// parent → canvas: peer roster + per-peer presence data (cursor positions,
// selection, etc.), sourced from the editor's Backend presence subscription.
// Canvas renders CanvasCursorsOverlay + PeerSelectionOverlay from this.
//
// canvas → parent: cursor-update messages, so the parent's `usePresence`
// heartbeat (which lives in the editor for auth reasons) can include the
// canvas-tracked cursor position. The canvas owns pointermove because the
// iframe is where pointer events actually fire.
//
// Schema mirrors the editor's `Peer` / `PresenceData` interfaces verbatim;
// the canvas reconstructs `Peer[]` from the message and feeds the same
// overlay components without any shape adapter.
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
// errorPort — canvas → parent (one-directional).
//
// Runtime errors captured inside the canvas iframe (react-live LiveContext
// errors, Vue runtime errors posted from in-iframe runtimes) flow out here
// and feed the editor's existing stateRenderStatusReporter, which writes
// Layer-2 errors to Backend.
// ---------------------------------------------------------------------------

export interface RuntimeErrorMessage {
  kind: 'runtime-error'
  stateId: string
  source: 'react' | 'vue'
  message: string
  stack?: string
}

export interface RuntimeErrorClearedMessage {
  kind: 'runtime-error-cleared'
  stateId: string
}

export type ErrorPortMessage = RuntimeErrorMessage | RuntimeErrorClearedMessage

// ---------------------------------------------------------------------------
// commandPort — bidirectional imperative commands.
//
// Anything that's neither doc-state nor a steady stream of events. Includes
// the palette drag handoff (the parent's CodeEditorToolbar palette card
// pointerdown → the canvas takes over the pointer for the drop).
// ---------------------------------------------------------------------------

// Parent → canvas

/**
 * Pushed by the editor whenever the active project's design system
 * resolves to a new adapter. Carries the YAML config (the source of
 * truth) plus pre-fetched Backend storage URLs for kind:live / kind:local
 * bundles. The canvas has no auth and cannot sign those URLs itself, so
 * the editor signs once and hands them over. The canvas re-runs the
 * shared `resolveCustomAdapter` to build the live React components.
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
 * Parent → canvas. Snapshot bodies are externalized to Backend storage, which
 * the canvas cannot read, so when the editor enters snapshot view mode it
 * fetches the body and hands it over here. The canvas injects it into the
 * matching snapshot's `data` so `Canvas.tsx`'s `currentDataSource` can render
 * the frozen version. `body: null` (or a non-matching `snapshotId`) clears it.
 */
export interface SetSnapshotViewBodyCommand {
  kind: 'set-snapshot-view-body'
  snapshotId: string | null
  body: SnapshotViewBody | null
}

/**
 * Pushes the workspace-wide Group / Flex Group / Text component defaults (DS
 * component tagNames, or null) to the canvas. The canvas falls back to these
 * when the active project hasn't set its own per-project override. Sent
 * independently of `set-design-system` so a defaults edit propagates even when
 * the DS is unchanged.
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
  /**
   * Optional zoom level to set while centering (1 = 100%). Mirrors the
   * pre-isolation `centerOnFrame(frameId, targetScale?)` contract used
   * by Sidebar / RightPanel comment clicks.
   */
  targetScale?: number
}

/**
 * Parent → canvas. Element-level sibling of `scroll-to-state`: pan (and
 * optionally zoom) the canvas so a specific element inside a state frame is
 * centered, and step the canvas into that frame so the element reads as
 * selected. The editor cannot resolve the element itself, since it lives two
 * documents away (inside the cross-origin canvas iframe, and then inside the
 * per-state frame iframe), so it hands over the durable `pid` and lets the
 * canvas do the lookup (`getStateFrame(stateId).getElementRect(pid)`).
 * Falls back to centering the frame when the pid isn't in the DOM.
 */
export interface ScrollToElementCommand {
  kind: 'scroll-to-element'
  stateId: string
  /** Durable `data-pid` of the element to reveal. */
  pid: string
  /** Optional zoom level to set while centering (1 = 100%). */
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
 * Canvas → parent. Fires once `allFramesReady` flips true inside the
 * canvas — every state frame's iframe has reported a `frame-ready`.
 * The editor uses this to drop its `CanvasLoadingOverlay` so the user
 * sees a single overlay fade-out spanning project hydrate → Y.Doc sync
 * → DS bundle load → frame paint, rather than several intermediate
 * shells flashing through.
 */
export interface CanvasReadyMessage {
  kind: 'canvas-ready'
}

/**
 * Canvas → parent. Streamed progress for the per-frame ready count
 * while frames are still booting. The editor uses this to render an
 * informative "Rendering states (n/m)…" label on the loading overlay
 * instead of a single static spinner string.
 */
export interface FrameReadyProgressMessage {
  kind: 'frame-ready-progress'
  ready: number
  total: number
}

/**
 * Canvas → parent. Streamed during a live / `kind: host` /
 * `kind: npm` design-system bundle download (see
 * `fetchBundleWithProgress` in `src/adapters/resolver.ts`). `total` is
 * the `content-length` header if the server provided one. It is falsy when
 * the response is chunk-encoded, in which case the editor falls back
 * to a byte-counter UI.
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
  /**
   * Pointer position in iframe-content coords. The host subtracts the canvas
   * iframe's bounding rect before sending, so the canvas can feed these
   * straight into `findStateFrameAtPoint` / `clientToCanvas`.
   */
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
 * Canvas → parent. The user dropped or pasted image file(s) onto the canvas.
 * The canvas iframe is cross-origin and has no Backend auth, so it ships the
 * `File` up; the editor uploads it to `_storage` and replies with
 * `image-upload-result` carrying a ready-to-insert snippet.
 *
 * The `File` is structured-cloned across the port. Do not place it in the
 * postMessage transfer array: Blobs are cloneable but not transferable, and a
 * transfer attempt throws `DataCloneError`. A ≤10 MB clone is fine.
 */
export interface RequestImageUploadCommand {
  kind: 'request-image-upload'
  requestId: string
  /** Structured-cloned across the port, never transferred. */
  file: File
  /** Carried explicitly, because a cloned Blob may drop `.name`. */
  fileName: string
  mime: string
  /** Decoded natural dimensions, or null when the bytes couldn't be measured. */
  naturalWidth: number | null
  naturalHeight: number | null
}

/**
 * Parent → canvas. Read style facts out of a state frame's own document.
 *
 * The Properties inspector runs editor-side, but every rendered element lives
 * inside a state frame's cross-origin iframe, so the editor cannot call
 * `getComputedStyle` on the selected element, and the frame's stylesheet is
 * opaque to it (`sheet.cssRules` throws `SecurityError` on a cross-origin
 * `<link>`). Both questions have to be asked inside the frame.
 *
 * Two questions ride one message because they are answered from the same place
 * in the same style flush:
 *
 * - `properties`: computed values for the selected element, so the inspector
 *   can show what the element really looks like (a design-system component's
 *   internal padding, or a value that came from a stylesheet rather than an
 *   inline style) instead of an empty field.
 * - `probeClasses`: what a class resolves to in this frame, measured by mounting
 *   a throwaway element and reading it back. The measurement is independent of
 *   where the CSS came from, so it works the same whether the CSS was built by
 *   Tailwind v3, v4, or a runtime JIT.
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

// Canvas → parent

export interface ValidatePidResponse {
  kind: 'validate-pid-response'
  requestId: string
  exists: boolean
}

/**
 * Canvas → parent. Answer to a `request-frame-style`.
 *
 * `found` distinguishes "the element resolved and these are its real computed
 * values" from "that element isn't in this frame's DOM". The second happens
 * routinely and benignly while a frame is still rendering, or when the
 * selection changed before the reply landed. The editor must not treat an
 * empty `computed` as "this element has no styles".
 */
export interface FrameStyleResultMessage {
  kind: 'frame-style-result'
  requestId: string
  /** False when the frame or the element couldn't be resolved. */
  found: boolean
  /** cssName → computed value. Empty when `found` is false. */
  computed: Record<string, string>
  /**
   * className → { cssName: value } for each requested probe class. A class
   * that resolves to nothing is absent, which is meaningful: it means the
   * stylesheet carries no rule for it.
   */
  probed: Record<string, Record<string, string>>
}

/**
 * Parent → canvas. Result of a `request-image-upload`. `snippet` is a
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
 * Canvas → parent. The user wrote a comment on an element in a frame.
 *
 * Every other canvas write goes straight into the bridged Y.Doc, but a comment
 * carries an identity: an author name and a `createdBy` user id. The canvas
 * iframe is cross-origin with no Backend auth, so it has neither. It used to
 * write the comment itself and stamp `author: 'Anonymous'`, so every comment
 * made on the canvas (i.e. every comment) was unattributed and fired no
 * notification.
 *
 * So identity-bearing writes cross the boundary instead. The canvas ships the
 * comment's content up, and the editor, where `currentUser` and the Backend
 * mutation live, runs its own `addComment`, which stamps the author, resolves
 * the snapshot scope, writes the Y.Doc and fires `comments.notifyComment`. The
 * write flows back down the doc port like any other, so the canvas needs no
 * reply. Same shape as `request-image-upload`, and for the same reason.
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
 * Same boundary as `request-add-comment`: a sticky note is signed by whoever
 * wrote it, and this bundle has no identity. The canvas mints the id (it needs
 * one immediately to select and focus the new note) and ships everything but
 * the author; the editor stamps that.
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

// Undo/redo is unified on the editor's authoritative UndoManager (issue #93).
// The canvas has no undo stack of its own; its controls proxy to the parent.

/** Canvas → parent: drive the editor's UndoManager. */
export interface UndoCommand {
  kind: 'undo'
}

/** Canvas → parent: drive the editor's UndoManager. */
export interface RedoCommand {
  kind: 'redo'
}

/**
 * Canvas → parent: open the editor's keyboard-shortcut overlay.
 *
 * Cmd+/ has to work wherever the pointer is, but most of the time focus is
 * inside the cross-origin canvas iframe, whose keydowns never reach the editor
 * window. So the canvas listens too and forwards, the same way it proxies
 * Cmd+Z. The overlay itself is editor-side: it lists shortcuts the canvas
 * does not own (dock windows, panels) and would be clipped by the iframe.
 */
export interface ShowShortcutsCommand {
  kind: 'show-shortcuts'
}

/**
 * Parent → canvas: the editor's undo-stack availability, so the canvas
 * toolbar's Undo/Redo buttons can enable/disable. Broadcast whenever the
 * stack changes and once at handshake.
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

// ---------------------------------------------------------------------------
// Utility: typed wrappers around port.postMessage / port.onmessage.
//
// These are intentionally tiny. They exist to localise the `as` casts so
// callers can stay strict. Use them in port wiring code (parentBridge,
// canvasBridge); regular feature code should call the higher-level hooks
// those modules expose.
// ---------------------------------------------------------------------------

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
