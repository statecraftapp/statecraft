import { forwardRef, type HTMLAttributes, type InputHTMLAttributes, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { cx } from '../cx'
import type { Length } from '../tokens'
import s from './Canvas.module.css'

// Chrome the canvas document draws around and over state frames: the stage,
// the frame header and artboard, resize handles, drop and selection overlays,
// banners and peer presence. Presentational only. Geometry is passed as props
// (it is measured or dragged at runtime); colour and type live in the module.
//
// None of this renders inside a user's design-system realm. CSS injected into
// those realms is out of scope (see .claude/docs/ui-library.md).

type DivProps = Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'>

/** Rect in the parent's coordinate space. */
export type CanvasRect = { left: number; top: number; width: number; height: number }

// ---- Document + viewport ----

/** The canvas iframe's root: a full-viewport column on the stage colour. */
export function CanvasDocument({ children }: { children: ReactNode }) {
  return <div className={s.document}>{children}</div>
}

/** Placeholder before the canvas has a project: the stage, plus one quiet status line bottom-left. */
export function CanvasBootShell({ message }: { message: ReactNode }) {
  return (
    <div className={s.bootShell}>
      <div className={s.bootStatus}>{message}</div>
    </div>
  )
}

/** The pannable, zoomable canvas area. `cursor` follows the active tool. */
export const CanvasViewport = forwardRef<HTMLDivElement, DivProps & { cursor?: string; children?: ReactNode }>(
  function CanvasViewport({ cursor, children, ...rest }, ref) {
    return <div ref={ref} className={s.viewport} style={cursor ? { cursor } : undefined} {...rest}>{children}</div>
  },
)

/** Everything inside pans and zooms together. */
export const CanvasTransformLayer = forwardRef<HTMLDivElement, { transform: string; animating?: boolean; children?: ReactNode }>(
  function CanvasTransformLayer({ transform, animating, children }, ref) {
    return <div ref={ref} className={cx(s.transformLayer, animating && s.animating)} style={{ transform }}>{children}</div>
  },
)

/** A full-size, click-through layer over the viewport for presence chrome. */
export const CanvasOverlayLayer = forwardRef<HTMLDivElement, { layer: 'selection' | 'cursors'; children?: ReactNode }>(
  function CanvasOverlayLayer({ layer, children }, ref) {
    return <div ref={ref} className={cx(s.overlayLayer, layer === 'selection' ? s.layerSelection : s.layerCursors)}>{children}</div>
  },
)

/**
 * An invisible full-viewport layer that dismisses floating chrome on any click.
 * Needed over the canvas because the cross-origin canvas iframe swallows pointer
 * events, so an outside-click listener in the editor document never hears them.
 * Render it beside the trigger, inside the chrome's stacking context.
 */
export function ClickAwayLayer({ onDismiss }: { onDismiss: () => void }) {
  return <div aria-hidden className={s.clickAway} onClick={onDismiss} />
}

// ---- State frame ----

/** One state frame: header, optional note, artboard. Reserves 28px below for the layout. */
export function CanvasFrame({ id, children }: { id?: string; children: ReactNode }) {
  return <div id={id} className={s.frame}>{children}</div>
}

/** Positioning context under the header: holds the artboard and lets resize handles straddle its clipped edge. */
export function FramePositioner({ children }: { children: ReactNode }) {
  return <div className={s.positioner}>{children}</div>
}

/** The frame's name in its header. `grab` when it drags the frame, `pointer` in viewer mode. */
export function FrameName({
  cursor = 'grab', children, ...rest
}: { cursor?: 'grab' | 'pointer'; children: ReactNode } & Omit<HTMLAttributes<HTMLSpanElement>, 'className' | 'style'>) {
  return <span className={cx(s.frameName, cursor === 'pointer' && s.frameNamePointer)} {...rest}>{children}</span>
}

/** Inline rename field that replaces `FrameName`. */
export function FrameNameInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style' | 'type'>) {
  return <input type="text" className={s.frameNameInput} {...props} />
}

/** The artboard a frame renders into. Size and the project's colours are runtime values. */
export const FrameArtboard = forwardRef<HTMLDivElement, DivProps & {
  width: Length
  minWidth?: Length
  height: Length
  /** Live resize drag: size follows the cursor with no easing. */
  resizing?: boolean
  selected?: boolean
  /** PR-review ring on a frame the pull request changed. */
  highlighted?: boolean
  /** Clip content to the artboard (editing); viewer mode lets it overflow. */
  clip?: boolean
  /** Project data: border colour (always a 1px border) and artboard fill. */
  borderColor?: string
  background?: string
  children?: ReactNode
}>(function FrameArtboard(
  { width, minWidth, height, resizing, selected, highlighted, clip, borderColor, background, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cx(s.artboard, resizing && s.artboardResizing, clip && s.artboardClip, selected && s.artboardSelected, highlighted && s.artboardHighlighted)}
      style={{
        width, minWidth, height,
        ['--frame-border' as string]: borderColor,
        backgroundColor: background,
      }}
      {...rest}
    >
      {children}
    </div>
  )
})

export type FrameResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

/**
 * Eight Figma-style resize handles: four edges and four corners with a grip dot.
 * Sized in screen pixels (divided by `scale`), so they stay constant at any zoom.
 * Render inside a `position: relative` box the size of the artboard.
 */
export function FrameResizeHandles({
  scale, onHandlePointerDown,
}: { scale: number; onHandlePointerDown: (handle: FrameResizeHandle, e: ReactPointerEvent) => void }) {
  const edge = 8 / scale
  const corner = 14 / scale
  const off = corner / 2
  const dot = 9 / scale
  // The artboard corner is rounded (--r-card: 11px, world units). Pull the
  // corner handles diagonally in towards the arc, trimmed back by eye.
  const inset = 11 * (1 - 1 / Math.SQRT2) - 1.25
  const grip = (
    <div className={s.resizeGrip} style={{ width: dot, height: dot, borderWidth: 1.5 / scale, borderRadius: 1 / scale }} />
  )
  const down = (h: FrameResizeHandle) => (e: ReactPointerEvent) => onHandlePointerDown(h, e)
  const edgeCls = (c: string) => cx(s.resizeEdge, c)
  const cornerCls = (c: string) => cx(s.resizeCorner, c)
  return (
    <>
      <div onPointerDown={down('n')} title="Resize" className={edgeCls(s.resizeNS)} style={{ top: -edge / 2, left: corner, right: corner, height: edge }} />
      <div onPointerDown={down('s')} title="Resize" className={edgeCls(s.resizeNS)} style={{ bottom: -edge / 2, left: corner, right: corner, height: edge }} />
      <div onPointerDown={down('w')} title="Resize" className={edgeCls(s.resizeEW)} style={{ left: -edge / 2, top: corner, bottom: corner, width: edge }} />
      <div onPointerDown={down('e')} title="Resize" className={edgeCls(s.resizeEW)} style={{ right: -edge / 2, top: corner, bottom: corner, width: edge }} />
      <div onPointerDown={down('nw')} title="Resize" className={cornerCls(s.resizeNWSE)} style={{ left: inset - off, top: inset - off, width: corner, height: corner }}>{grip}</div>
      <div onPointerDown={down('ne')} title="Resize" className={cornerCls(s.resizeNESW)} style={{ right: inset - off, top: inset - off, width: corner, height: corner }}>{grip}</div>
      <div onPointerDown={down('se')} title="Resize" className={cornerCls(s.resizeNWSE)} style={{ right: inset - off, bottom: inset - off, width: corner, height: corner }}>{grip}</div>
      <div onPointerDown={down('sw')} title="Resize" className={cornerCls(s.resizeNESW)} style={{ left: inset - off, bottom: inset - off, width: corner, height: corner }}>{grip}</div>
    </>
  )
}

// ---- Canvas-level overlays ----

/** Static outline where a dragged palette component would land as a new frame. Never a live iframe. */
export function DropGhost({ x, y, width, height, children }: { x: number; y: number; width: number; height: number; children: ReactNode }) {
  return (
    <div className={s.dropGhost} style={{ left: x, top: y, width, height }}>
      <span className={s.dropGhostLabel}>{children}</span>
    </div>
  )
}

/** Rubber-band selection rectangle. */
export function MarqueeRect(rect: CanvasRect) {
  return <div className={s.marquee} style={rect} />
}

/** One alignment guide line while dragging or resizing. */
export function SnapGuideLine(rect: CanvasRect) {
  return <div className={s.snapGuide} style={rect} />
}

/** The live W × H chip beside a frame being resized. Sized in screen pixels. */
export function SizeReadout({ x, y, scale, children }: { x: number; y: number; scale: number; children: ReactNode }) {
  return (
    <div
      className={s.sizeReadout}
      style={{
        left: x,
        top: y,
        transform: `translate(${8 / scale}px, ${8 / scale}px)`,
        fontSize: 11 / scale,
        padding: `${2 / scale}px ${6 / scale}px`,
        borderRadius: 4 / scale,
      }}
    >
      {children}
    </div>
  )
}

/**
 * A notice pinned top-centre over the canvas. `accent` marks a mode the user is
 * in (with an `action` to leave it); `passive` is a transient hint that lets
 * clicks through.
 */
export function CanvasBanner({
  tone = 'neutral', passive, action, children,
}: { tone?: 'neutral' | 'accent'; passive?: boolean; action?: ReactNode; children: ReactNode }) {
  return (
    <div className={cx(s.banner, tone === 'accent' && s.bannerAccent, passive && s.bannerPassive)}>
      {action ? <span>{children}</span> : children}
      {action}
    </div>
  )
}

/** The SVG layer transition arrows draw into. Click-through except where a child opts in. */
export function TransitionLayer({ width, height, children }: { width: number; height: number; children: ReactNode }) {
  return <svg className={s.transitionLayer} style={{ width, height }}>{children}</svg>
}

// ---- Peer presence ----

/** A collaborator's cursor and name tag. The colour is theirs. */
export function PeerCursor({ x, y, color, name }: { x: number; y: number; color: string; name: string }) {
  return (
    <div className={s.peerCursor} style={{ transform: `translate(${x}px, ${y}px)` }}>
      <svg width="20" height="20" viewBox="0 0 24 24" className={s.peerCursorArrow}>
        <path d="M5 3L19 12L12 14L9 21L5 3Z" fill={color} stroke="white" strokeWidth="1.2" strokeLinejoin="round" />
      </svg>
      <div className={s.peerCursorName} style={{ background: color }}>{name}</div>
    </div>
  )
}

// ---- Inside a frame host ----

/**
 * The transparent layer over a frame's render that takes pointer input.
 * `edit` selects, `copy` while placing a component, `view` for commenting in viewer mode.
 */
export function FrameHitLayer({ mode = 'edit', ...rest }: { mode?: 'edit' | 'copy' | 'view' } & DivProps) {
  return <div className={cx(s.hitLayer, mode === 'copy' && s.hitLayerCopy, mode === 'view' && s.hitLayerView)} {...rest} />
}

/** Outline over an element: `descent` previews a double-click target, `comment` marks the element being commented on. */
export function ElementOutline({ kind, rect }: { kind: 'descent' | 'comment'; rect: CanvasRect }) {
  return <div className={cx(s.elementOutline, kind === 'descent' ? s.descentOutline : s.commentOutline)} style={rect} />
}

/** Where a dragged element will land: a box for `inside`, a 2px line for `before` / `after`. */
export function DropIndicator({
  rect, position, valid, axis = 'vertical',
}: { rect: CanvasRect; position: 'before' | 'after' | 'inside'; valid: boolean; axis?: 'vertical' | 'horizontal' }) {
  const base = cx(s.dropIndicator, !valid && s.dropInvalid)
  if (position === 'inside') {
    return <div className={cx(base, s.dropInside)} style={rect} />
  }
  if (axis === 'horizontal') {
    const left = position === 'before' ? rect.left - 1 : rect.left + rect.width - 1
    return <div className={cx(base, s.dropLine)} style={{ left, top: rect.top, width: 2, height: rect.height }} />
  }
  const top = position === 'before' ? rect.top - 1 : rect.top + rect.height - 1
  return <div className={cx(base, s.dropLine)} style={{ left: rect.left, top, width: rect.width, height: 2 }} />
}

/**
 * A fixed, initially hidden box for chrome positioned by script each frame
 * (a comment thread beside its element). The script sets left, top and visibility.
 */
export const FloatingAnchor = forwardRef<HTMLDivElement, { children: ReactNode }>(function FloatingAnchor({ children }, ref) {
  return <div ref={ref} className={s.floatingAnchor}>{children}</div>
})
