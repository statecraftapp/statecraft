import {
  forwardRef,
  type CSSProperties,
  type FormEvent,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { DragHandleDots2Icon } from '@radix-ui/react-icons'
import { cx } from '../cx'
import type { Length } from '../tokens'
import s from './Panels.module.css'

// Content pieces for the editor's dock windows and details card. Drag-and-drop
// stays in the app: the sortable pieces take the dnd-kit ref, transform and
// handle props as arguments.

/** A dock window region that fills the remaining height. Scrolls unless `scroll={false}`. */
export const PanelArea = forwardRef<HTMLDivElement, {
  /** The secondary surface fill (--ink-1). */
  recessed?: boolean
  /** Faded: stale content under an error. */
  dimmed?: boolean
  scroll?: boolean
  children: ReactNode
}>(function PanelArea({ recessed, dimmed, scroll = true, children }, ref) {
  return <div ref={ref} className={cx(s.area, scroll && s.areaScroll, recessed && s.recessed, dimmed && s.dimmed)}>{children}</div>
})

/** The ruled strip at the top of a dock window (a filter field). */
export function PanelHeader({ children }: { children: ReactNode }) {
  return <div className={s.header}>{children}</div>
}

/** The recessed strip at the bottom of a dock window, usually an add form. */
export function PanelFooter({
  onSubmit, direction = 'row', children,
}: {
  /** Renders a `<form>` with this submit handler. */
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void
  direction?: 'row' | 'column'
  children: ReactNode
}) {
  const className = cx(s.footer, direction === 'column' && s.footerColumn)
  return onSubmit
    ? <form className={className} onSubmit={onSubmit}>{children}</form>
    : <div className={className}>{children}</div>
}

/**
 * One section of the details card: an uppercase label (with an optional
 * trailing action or count) over its content. Sections after one another are
 * ruled; the last is not.
 */
export function DetailsSection({
  label, heading, action, end, children,
}: {
  label?: ReactNode
  /** Render the label as a heading (`h3`), with more space under it. */
  heading?: boolean
  /** Right-aligned beside the label: an Edit button, a count. */
  action?: ReactNode
  /** Push to the bottom of the card. */
  end?: boolean
  children?: ReactNode
}) {
  const Label = heading ? 'h3' : 'span'
  return (
    <div className={cx(s.section, end && s.sectionEnd)}>
      {label !== undefined ? (
        <div className={cx(s.sectionHead, heading && s.sectionHeading)}>
          <Label className={s.sectionLabel}>{label}</Label>
          {action}
        </div>
      ) : null}
      {children}
    </div>
  )
}

/**
 * A sortable state in the States panel: grip, error dot, name, actions. The
 * active state is filled with the accent.
 */
export const StateChip = forwardRef<HTMLSpanElement, {
  active?: boolean
  /** The name is an input: text cursor, grip disabled. */
  editing?: boolean
  /** Sortable transform and transition only. */
  style?: CSSProperties
  onClick?: (e: MouseEvent<HTMLSpanElement>) => void
  /** dnd-kit attributes and listeners for the grip. */
  handleProps?: HTMLAttributes<HTMLDivElement>
  /** A red (won't render) or amber (syntax error) dot, with this tooltip. */
  status?: { tone: 'warning' | 'error'; label: string } | null
  name: ReactNode
  actions?: ReactNode
}>(function StateChip({ active, editing, style, onClick, handleProps, status, name, actions }, ref) {
  return (
    <span ref={ref} style={style} className={cx(s.chip, active && s.chipActive, editing && s.chipEditing)} onClick={onClick}>
      <div {...handleProps} className={s.chipHandle} onClick={(e) => e.stopPropagation()}>
        <DragHandleDots2Icon width={12} height={12} />
      </div>
      {status ? (
        <span title={status.label} aria-label={status.label} className={cx(s.chipDot, status.tone === 'warning' && s.chipDotWarning)} />
      ) : null}
      <span className={s.chipName}>{name}</span>
      {actions ? <span className={s.chipActions}>{actions}</span> : null}
    </span>
  )
})

/** The inline rename field inside a StateChip: borderless, in the chip's own type. */
export const StateChipInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style'>>(
  function StateChipInput(props, ref) {
    return <input ref={ref} className={s.chipInput} {...props} />
  },
)

/** A small icon action in a StateChip (rename, delete). */
export function StateChipAction({
  label, onClick, children,
}: { label: string; onClick: (e: MouseEvent<HTMLButtonElement>) => void; children: ReactNode }) {
  return (
    <button type="button" title={label} aria-label={label} className={s.chipAction} onClick={onClick}>
      {children}
    </button>
  )
}

/** One element in the Layers tree: grip, kind icon, name, indented by depth. */
export const TreeRow = forwardRef<HTMLDivElement, {
  active?: boolean
  depth: number
  /** Sortable transform and transition only. */
  style?: CSSProperties
  onClick?: (e: MouseEvent<HTMLDivElement>) => void
  handleProps?: HTMLAttributes<HTMLDivElement>
  icon: ReactNode
  children: ReactNode
}>(function TreeRow({ active, depth, style, onClick, handleProps, icon, children }, ref) {
  return (
    <div
      ref={ref}
      className={cx(s.treeRow, active && s.treeRowActive)}
      style={{ ...style, paddingLeft: depth * 16 + 8 }}
      onClick={onClick}
    >
      <div {...handleProps} className={s.treeHandle} onClick={(e) => e.stopPropagation()}>
        <DragHandleDots2Icon width={14} height={14} />
      </div>
      <span className={s.treeIcon}>{icon}</span>
      <span className={s.treeLabel}>{children}</span>
    </div>
  )
})

/** A component in the Components palette: its preview and name. Click to place, drag to drop. */
export function PaletteTile({
  title, label, onPointerDown, onClick, children,
}: {
  title?: string
  label: ReactNode
  onPointerDown?: (e: PointerEvent<HTMLButtonElement>) => void
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void
  /** The preview. */
  children: ReactNode
}) {
  return (
    <button type="button" title={title} className={s.tile} onPointerDown={onPointerDown} onClick={onClick}>
      {children}
      <span className={s.tileLabel}>{label}</span>
    </button>
  )
}

/**
 * A rounded, clipped box that holds a design-system preview. Size and
 * background are runtime values: the slot size and the design system's own
 * frame background.
 */
export const PreviewSlot = forwardRef<HTMLDivElement, {
  width?: Length
  height?: Length
  maxWidth?: Length
  aspectRatio?: number | string
  background?: string
  /** Ignore the pointer, so a click reaches the tile around it. */
  inert?: boolean
  children?: ReactNode
}>(function PreviewSlot({ width, height, maxWidth, aspectRatio, background, inert, children }, ref) {
  return (
    <div ref={ref} className={cx(s.slot, inert && s.slotInert)} style={{ width, height, maxWidth, aspectRatio, background }}>
      {children}
    </div>
  )
})

/** A captured preview image filling its slot. */
export function PreviewShot({ src }: { src: string }) {
  return <img src={src} alt="" draggable={false} className={s.shot} />
}

/** The waiting state for a preview slot: a ring, turning while work is queued for it. */
export function PreviewPlaceholder({ spinning }: { spinning: boolean }) {
  return (
    <div className={s.placeholder}>
      <div className={cx(s.placeholderRing, spinning && s.placeholderSpinning)} />
    </div>
  )
}

/** The code editor's flex host; the error bar sits pinned above the CodeMirror scroller. */
export const CodeScroll = forwardRef<HTMLDivElement, { children: ReactNode }>(function CodeScroll({ children }, ref) {
  return <div ref={ref} className={s.codeScroll}>{children}</div>
})

/** A syntax or security error pinned over the code: where, then the message. */
export const CodeErrorBar = forwardRef<HTMLDivElement, { location: ReactNode; message: ReactNode; title?: string; onClick?: () => void }>(
  function CodeErrorBar({ location, message, title, onClick }, ref) {
    if (onClick) {
      return (
        <button type="button" className={cx(s.codeError, s.codeErrorInteractive)} title={title} onClick={onClick}>
          <span className={s.codeErrorWhere}>{location}</span>
          <span className={s.codeErrorMessage}>{message}</span>
        </button>
      )
    }
    return (
      <div ref={ref} className={s.codeError} title={title}>
        <span className={s.codeErrorWhere}>{location}</span>
        <span className={s.codeErrorMessage}>{message}</span>
      </div>
    )
  },
)

/** The keyboard-shortcut sheet: groups in a responsive grid and a footnote. */
export function ShortcutSheet({ footnote, children }: { footnote?: ReactNode; children: ReactNode }) {
  return (
    <div className={s.sheet}>
      <div className={s.sheetGrid}>{children}</div>
      {footnote ? <p className={s.footnote}>{footnote}</p> : null}
    </div>
  )
}

export function ShortcutGroup({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section>
      <h3 className={s.groupTitle}>{title}</h3>
      <dl>{children}</dl>
    </section>
  )
}

/** One shortcut: the keys on the left, what they do on the right. */
export function ShortcutRow({ keys, action }: { keys: ReactNode; action: ReactNode }) {
  return (
    <div className={s.shortcutRow}>
      <dt className={s.shortcutKeys}>{keys}</dt>
      <dd className={s.shortcutAction}>{action}</dd>
    </div>
  )
}
