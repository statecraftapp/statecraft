import {
  forwardRef,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { Cross2Icon, DragHandleDots2Icon, MinusIcon, Pencil1Icon, PlusIcon, ZoomInIcon, ZoomOutIcon } from '@radix-ui/react-icons'
import { cx } from '../cx'
import { IconButton } from '../Button/Button'
import s from './Editor.module.css'

// The editor chrome that floats over the canvas. Presentational only: drag,
// resize, focus order and data stay in the app components, which pass
// geometry and handlers in.
//
// Each surface carries `data-editor-chrome` so FloatingWindow can measure the
// fixed chrome it must keep clear of without reaching for a class name.

/** A draggable, resizable window over the canvas: grip, title, close, body, resize corner. */
export function FloatingWindowFrame({
  title, actions, closeLabel, onClose, x, y, width, height, zIndex, animating,
  onPointerDown, onTitlebarPointerDown, onResizePointerDown, children,
}: {
  title: ReactNode
  /** Optional compact controls rendered in the titlebar to the left of Close. */
  actions?: ReactNode
  /** Accessible name for the close button ("Close States"). Its tooltip is "Close". */
  closeLabel: string
  onClose: () => void
  x: number
  y: number
  width: number
  height: number
  zIndex: number
  /** Slide `left`/`top` (a programmatic re-flow, not a drag). */
  animating?: boolean
  onPointerDown?: (e: PointerEvent<HTMLDivElement>) => void
  onTitlebarPointerDown?: (e: PointerEvent<HTMLDivElement>) => void
  onResizePointerDown?: (e: PointerEvent<HTMLDivElement>) => void
  children: ReactNode
}) {
  return (
    <div
      className={cx(s.glass, s.window, animating && s.windowAnimating)}
      style={{ left: x, top: y, width, height, zIndex }}
      onPointerDown={onPointerDown}
    >
      <div className={s.titlebar} onPointerDown={onTitlebarPointerDown}>
        <span className={s.grip}><DragHandleDots2Icon /></span>
        <span className={s.windowTitle}>{title}</span>
        {actions ? <span className={s.windowActions}>{actions}</span> : null}
        <IconButton label={closeLabel} title="Close" onClick={onClose}>
          <Cross2Icon />
        </IconButton>
      </div>
      <div className={s.windowBody}>{children}</div>
      <div className={s.resize} onPointerDown={onResizePointerDown} title="Resize" />
    </div>
  )
}

/** The bottom-centre glass pill that holds the panel toggles and canvas tools. */
export function DockBar({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={cx(s.glass, s.dock)} role="toolbar" aria-label={label} data-editor-chrome="dock">
      {children}
    </div>
  )
}

export type DockButtonProps = {
  icon: ReactNode
  /** Visible label. Omit for a square icon-only tool (give it an `aria-label`). */
  label?: ReactNode
  /** Accent count chip after the label (unresolved comments). */
  badge?: number
  /** Open panel or armed tool: accent fill. */
  active?: boolean
  /** Tighter sides, for a caret beside another tool. */
  slim?: boolean
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style'>

/** One dock chip: a panel toggle, a labelled action or an icon tool. */
export const DockButton = forwardRef<HTMLButtonElement, DockButtonProps>(function DockButton(
  { icon, label, badge, active, slim, type, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={cx(s.dockButton, label === undefined && s.dockIconOnly, slim && s.dockSlim, active && s.dockActive)}
      {...rest}
    >
      <span className={s.dockIcon}>{icon}</span>
      {label !== undefined ? <span>{label}</span> : null}
      {badge != null ? <span className={s.dockBadge}>{badge}</span> : null}
    </button>
  )
})

/** Groups a dock chip with its attached "+" so the two read as a pair. */
export const DockItem = forwardRef<HTMLDivElement, { children: ReactNode }>(function DockItem({ children }, ref) {
  return <div ref={ref} className={s.dockItem}>{children}</div>
})

/** The "+" create action attached to a dock chip (Add state, Add comment). */
export const DockAddButton = forwardRef<
  HTMLButtonElement,
  { active?: boolean } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'children'>
>(function DockAddButton({ active, type, ...rest }, ref) {
  return (
    <button ref={ref} type={type ?? 'button'} className={cx(s.dockAdd, active && s.dockActive)} {...rest}>
      <PlusIcon />
    </button>
  )
})

/** A short vertical rule between the dock's groups. */
export function DockDivider() {
  return <span className={s.dockDivider} role="separator" aria-orientation="vertical" />
}

function StatecraftMark() {
  return (
    <svg width="18" height="18" viewBox="-2.67 -2.67 21.33 21.33" fill="none" aria-hidden>
      <path fill="currentColor" d="M8 4.8A3.2 3.2 0 0 0 11.2 8H16v8H8v-4.8A3.2 3.2 0 0 0 4.8 8H0V0h8z" />
    </svg>
  )
}

/**
 * The top-left project card. The header holds the Statecraft mark (back to all
 * projects), the project name, rename and minimise. Minimised, the name and an
 * expand icon become one button and the body is hidden.
 */
export function DetailsCardFrame({
  title, zIndex, collapsed, onPointerDown, onHome, onExpand, onMinimise, onRename, rename, children,
}: {
  title: string
  zIndex: number
  collapsed: boolean
  onPointerDown?: (e: PointerEvent<HTMLDivElement>) => void
  onHome: () => void
  onExpand: () => void
  onMinimise: () => void
  onRename: () => void
  /** Present while the name is being edited inline. */
  rename?: {
    value: string
    onChange: (value: string) => void
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void
    onDone: () => void
  } | null
  children?: ReactNode
}) {
  return (
    <div
      className={cx(s.glass, s.card, collapsed && s.cardCollapsed)}
      style={{ zIndex }}
      onPointerDown={onPointerDown}
      data-editor-chrome="details-card"
    >
      <div className={s.cardHeader}>
        <button type="button" className={cx(s.cardIcon, s.cardHome)} title="All projects" aria-label="All projects" onClick={onHome}>
          <StatecraftMark />
        </button>
        {collapsed ? (
          <button type="button" className={s.cardExpand} title="Expand details" aria-label="Expand details" onClick={onExpand}>
            <span className={s.cardTitle} title={title}>{title}</span>
            <PlusIcon />
          </button>
        ) : rename ? (
          <>
            <input
              type="text"
              className={s.cardTitleInput}
              autoFocus
              value={rename.value}
              onChange={(e) => rename.onChange(e.target.value)}
              onFocus={(e) => e.target.select()}
              onKeyDown={rename.onKeyDown}
            />
            <button type="button" className={s.cardDone} onClick={rename.onDone}>Done</button>
          </>
        ) : (
          <>
            <span className={s.cardTitle} title={title}>{title}</span>
            <button type="button" className={cx(s.cardIcon, s.cardRename)} title="Rename project" aria-label="Rename project" onClick={onRename}>
              <Pencil1Icon />
            </button>
            <button type="button" className={cx(s.cardIcon, s.cardToggle)} title="Minimise details" aria-label="Minimise details" onClick={onMinimise}>
              <MinusIcon />
            </button>
          </>
        )}
      </div>
      {collapsed ? null : children}
    </div>
  )
}

/** The top-right glass bar that holds sync status, presence and view controls. */
export function StatusToolbarFrame({ children }: { children: ReactNode }) {
  return <div className={cx(s.glass, s.toolbar)} data-editor-chrome="status-toolbar">{children}</div>
}

export type ToolbarButtonProps = {
  icon?: ReactNode
  /** Visible text after the icon ("Play"). */
  label?: ReactNode
  /** On (comments shown, viewing a version): accent fill. */
  active?: boolean
  /** A fixed 26px square for a single glyph ("?"). */
  square?: boolean
  /** Shows a red dot in the corner, with this tooltip. */
  dot?: string
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'children'>

/** A bordered button in the status toolbar. */
export const ToolbarButton = forwardRef<HTMLButtonElement, ToolbarButtonProps>(function ToolbarButton(
  { icon, label, active, square, dot, type, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={cx(s.toolbarButton, label !== undefined && s.toolbarLabelled, square && s.toolbarSquare, active && s.toolbarActive)}
      {...rest}
    >
      {icon}
      {label}
      {dot ? <span className={s.toolbarDot} title={dot} /> : null}
    </button>
  )
})

/** A toolbar control with its trailing text, and an optional notice pinned under it. */
export function ToolbarCluster({ notice, children }: { notice?: ReactNode; children: ReactNode }) {
  return (
    <div className={s.cluster}>
      {notice ? <div className={s.clusterNotice}>{notice}</div> : null}
      {children}
    </div>
  )
}

/** Zoom out, the zoom level (click to reset), zoom in. Reset is disabled when `onReset` is absent. */
export function ZoomControl({
  percent, onZoomIn, onZoomOut, onReset,
}: { percent: number; onZoomIn?: () => void; onZoomOut?: () => void; onReset?: () => void }) {
  return (
    <div className={s.zoom}>
      {onZoomOut ? (
        <button type="button" className={s.zoomStep} onClick={onZoomOut} title="Zoom out"><ZoomOutIcon /></button>
      ) : null}
      <button
        type="button"
        className={s.zoomReadout}
        onClick={onReset}
        disabled={!onReset}
        title={onReset ? 'Reset zoom to 100%' : undefined}
      >
        {percent}%
      </button>
      {onZoomIn ? (
        <button type="button" className={s.zoomStep} onClick={onZoomIn} title="Zoom in"><ZoomInIcon /></button>
      ) : null}
    </div>
  )
}

/** Draws its icon mirrored left to right (Redo from the Undo glyph). */
export function Mirror({ children }: { children: ReactNode }) {
  return <span className={s.mirror}>{children}</span>
}

/** Full-viewport canvas-first shell: mounts the canvas stage and floating chrome. */
export function EditorViewport({ canvas, children }: { canvas: ReactNode; children?: ReactNode }) {
  return (
    <div className={s.viewport}>
      <main className={s.mainContent}>
        <div className={s.canvasArea}>{canvas}</div>
      </main>
      {children}
    </div>
  )
}

/** Skeleton shell shown while waiting for an active project to hydrate. */
export function EditorLoadingSkeleton({ children }: { children: ReactNode }) {
  return (
    <div className={s.viewport}>
      <div className={s.skeletonSidebar} aria-hidden />
      <main className={s.mainContent}>
        <div className={s.skeletonToolbar} aria-hidden />
        <div className={s.canvasArea}>{children}</div>
      </main>
    </div>
  )
}

