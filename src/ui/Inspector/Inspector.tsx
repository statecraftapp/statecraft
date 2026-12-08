import {
  forwardRef,
  type ButtonHTMLAttributes, type CSSProperties, type HTMLAttributes, type InputHTMLAttributes,
  type MouseEvent, type PointerEvent, type ReactNode, type SelectHTMLAttributes,
} from 'react'
import { ChevronDownIcon } from '@radix-ui/react-icons'
import { cx } from '../cx'
import { IconButton } from '../Button/Button'
import { PopoverSurface } from '../Popover/Popover'
import type { Length } from '../tokens'
import s from './Inspector.module.css'

// The Properties inspector's presentational pieces. Pure: props in, markup out,
// no app context. The marketing films import InspectorSectionHeader (through
// src/components/inspector/SectionHeader.tsx), so keep this module free of
// anything a Remotion bundle cannot load.

/* ---- Frame ---------------------------------------------------------------- */

/** The floating glass frame the inspector sits in, top-right over the canvas. */
export function InspectorWindow({
  label, zIndex, onPointerDown, children,
}: {
  label: string
  /** From the dock's shared focus order. */
  zIndex: number
  onPointerDown?: (e: PointerEvent<HTMLDivElement>) => void
  children: ReactNode
}) {
  return (
    <div className={s.window} role="complementary" aria-label={label} style={{ zIndex }} onPointerDown={onPointerDown}>
      {children}
    </div>
  )
}

/** A one-line glass hint where the inspector will appear. Fades in, ignores the pointer. */
export function FloatingHint({ children }: { children: ReactNode }) {
  return <div className={s.hint} role="status">{children}</div>
}

/** The inspector's scrolling column. `inline` drops the fill-and-scroll for a panel embedded in another surface. */
export function InspectorPanel({
  disabled, inline, children, ...rest
}: {
  /** Faded and inert. */
  disabled?: boolean
  inline?: boolean
  children?: ReactNode
} & Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'>) {
  return <div className={cx(inline ? s.inline : s.panel, disabled && s.disabled)} {...rest}>{children}</div>
}

/** The ruled block at the top of the panel: what is selected, a close button, and anything else about it. */
export function InspectorHeader({
  title, eyebrow, onClose, closeLabel = 'Close', children,
}: {
  title: ReactNode
  /** Small uppercase line above the title: "Transition", "Sticky note". */
  eyebrow?: ReactNode
  onClose?: () => void
  closeLabel?: string
  children?: ReactNode
}) {
  return (
    <div className={s.header}>
      <div className={s.headerTop}>
        {eyebrow ? (
          <div>
            <div className={s.headerEyebrow}>{eyebrow}</div>
            {title}
          </div>
        ) : title}
        {onClose ? <IconButton label={closeLabel} onClick={onClose}>✕</IconButton> : null}
      </div>
      {children}
    </div>
  )
}

/** A titled divider between inspector sections ("Props", "Transitions", "Styles"). */
export function InspectorSectionHeader({
  title, description, first,
}: {
  title: ReactNode
  description: ReactNode
  /** First section in the panel: no top rule, since the header's rule already separates it. */
  first?: boolean
}) {
  return (
    <div className={cx(s.sectionHeader, first && s.sectionHeaderFirst)}>
      <div className={s.sectionTitle}>{title}</div>
      <div className={s.sectionDescription}>{description}</div>
    </div>
  )
}

/** A collapsible group of property rows with an uppercase summary (Layout, Typography). Open by default. */
export function PropertyGroup({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <details open>
      <summary className={s.groupSummary}>{label}</summary>
      <div className={s.groupBody}>{children}</div>
    </details>
  )
}

/** A label over its control. */
export function PropertyRow({
  label, labelAccessory, action, caps, gap = 1, children,
}: {
  label: ReactNode
  /** Chips beside the label (where the value came from). */
  labelAccessory?: ReactNode
  /** Right-aligned beside the label (Clear, an expand toggle). */
  action?: ReactNode
  /** Uppercase label, for a sub-heading inside a section. */
  caps?: boolean
  gap?: 1 | 1.5 | 2
  children?: ReactNode
}) {
  const labelEl = (
    <label className={cx(s.label, caps && s.caps)}>
      {labelAccessory ? <span>{label}</span> : label}
      {labelAccessory}
    </label>
  )
  return (
    <div className={cx(s.row, gap === 1 ? s.gap1 : gap === 1.5 ? s.gap15 : s.gap2)}>
      {action ? <div className={s.labelRow}>{labelEl}{action}</div> : labelEl}
      {children}
    </div>
  )
}

/** Two equal columns of compact fields (the spacing box). */
export function FieldGrid({ children }: { children: ReactNode }) {
  return <div className={s.grid}>{children}</div>
}

/* ---- Fields --------------------------------------------------------------- */

export type InspectorInputProps = {
  /** Drawn inside the field's leading edge. */
  icon?: ReactNode
  /** Tighter icon inset, for fields two or four to a row. */
  compact?: boolean
  /** Italic secondary text: nothing is declared, so the field shows a computed value. */
  muted?: boolean
  /** Take the remaining width in a row. */
  grow?: boolean
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style'>

/** The inspector's text field: 8px padding, an optional leading icon. */
export const InspectorInput = forwardRef<HTMLInputElement, InspectorInputProps>(function InspectorInput(
  { icon, compact, muted, grow, type = 'text', ...rest },
  ref,
) {
  return (
    <div className={cx(s.field, grow && s.fieldGrow)}>
      {icon ? <span className={s.fieldIcon}>{icon}</span> : null}
      <input
        ref={ref}
        type={type}
        className={cx(s.input, !!icon && (compact ? s.withIconCompact : s.withIcon), muted && s.muted)}
        {...rest}
      />
    </div>
  )
})

/** The unit dropdown beside a length field. */
export const UnitSelect = forwardRef<HTMLSelectElement, {
  compact?: boolean
  children: ReactNode
} & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'style'>>(function UnitSelect({ compact, children, ...rest }, ref) {
  return <select ref={ref} className={cx(s.input, s.unit, compact && s.unitCompact)} {...rest}>{children}</select>
})

/** A W / H frame-size field: letter prefix, bare input, and a ▾ that toggles a preset menu. */
export const DimensionInput = forwardRef<HTMLInputElement, {
  prefix: ReactNode
  fullWidth?: boolean
  /** Mouse-down on the ▾. Default is prevented so the input keeps focus. */
  onToggleMenu: () => void
  menuLabel?: string
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style' | 'prefix'>>(function DimensionInput(
  { prefix, fullWidth, onToggleMenu, menuLabel = 'Common sizes', type = 'text', ...rest },
  ref,
) {
  return (
    <div className={s.dimension}>
      <span className={s.dimensionPrefix}>{prefix}</span>
      <input ref={ref} type={type} className={cx(s.dimensionInput, fullWidth && s.dimensionFull)} {...rest} />
      <span
        className={s.dimensionMenu}
        title={menuLabel}
        onMouseDown={(e) => { e.preventDefault(); onToggleMenu() }}
      >▾</span>
    </div>
  )
})

/* ---- Colour --------------------------------------------------------------- */

/** A native colour input drawn as a 24px swatch. `hidden` keeps it only for its picker. */
export const ColorWell = forwardRef<HTMLInputElement, {
  hidden?: boolean
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style' | 'type' | 'hidden'>>(function ColorWell({ hidden, ...rest }, ref) {
  return <input ref={ref} type="color" className={hidden ? s.colorWellHidden : s.colorWell} {...rest} />
})

/** A colour chip. `color` is the user's value (a token, a hex); empty draws a checkerboard. */
export function ColorSwatch({
  color, borderColor, size = 'sm', round, active, ...rest
}: {
  color: string
  /** Edge colour for a round swatch (sticky-note colours carry their own). */
  borderColor?: string
  size?: 'sm' | 'md'
  round?: boolean
  active?: boolean
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'color'>) {
  const empty = color.trim() === ''
  return (
    <button
      type="button"
      className={cx(s.swatch, size === 'sm' ? s.swatchSm : s.swatchMd, round && s.swatchRound, active && s.swatchActive, empty && s.swatchEmpty)}
      style={{ '--swatch': empty ? undefined : color, '--swatch-border': borderColor } as CSSProperties}
      {...rest}
    />
  )
}

/* ---- Chips ---------------------------------------------------------------- */

/** A wrapping row of chips or swatches. `dimmed` while they have nothing to act on. */
export function ChipRow({
  dimmed, children, ...rest
}: { dimmed?: boolean; children: ReactNode } & Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'>) {
  return <div className={cx(s.chipRow, dimmed && s.chipRowDimmed)} {...rest}>{children}</div>
}

/** A design-token chip: click to apply. `active` when the field already holds it. */
export function TokenChip({
  active, children, ...rest
}: { active?: boolean; children: ReactNode } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style'>) {
  return <button type="button" className={s.tokenChip} data-active={active ? '' : undefined} {...rest}>{children}</button>
}

/** A tiny label chip inside a property label: "overrides size", a class name. */
export function InlineChip({ mono, title, children }: { mono?: boolean; title?: string; children: ReactNode }) {
  return <span className={cx(s.inlineChip, mono && s.inlineChipMono)} title={title}>{children}</span>
}

/** Mutually exclusive values as separate bordered chips that wrap. The chosen one fills with the selection colour. */
export function OptionChips({
  value, options, onChange,
}: {
  value: string
  options: ReadonlyArray<{ value: string; label: string }>
  onChange: (value: string) => void
}) {
  return (
    <div role="radiogroup" className={s.options}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          title={opt.label}
          className={s.option}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

/** Icon options in an inset track (alignment, text-align). Each icon's title is its tooltip. */
export function IconToggleGroup({
  value, options, onChange,
}: {
  value: string
  options: ReadonlyArray<{ value: string; icon: ReactNode; title?: string }>
  onChange: (value: string) => void
}) {
  return (
    <div role="radiogroup" className={cx(s.track, s.iconTrack)}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          title={opt.title || opt.value}
          className={cx(s.segment, s.iconSegment)}
          onClick={() => onChange(opt.value)}
        >
          {opt.icon}
        </button>
      ))}
    </div>
  )
}

/** Breakpoint tabs in an inset track. `marked` puts a dot on a tab that holds a value. */
export function BreakpointTabs({
  value, breakpoints, onChange,
}: {
  value: string
  breakpoints: ReadonlyArray<{ name: string; title: string; marked?: boolean }>
  onChange: (name: string) => void
}) {
  return (
    <div role="tablist" aria-label="Breakpoint" className={s.track}>
      {breakpoints.map((bp) => (
        <button
          key={bp.name}
          type="button"
          role="tab"
          aria-selected={bp.name === value}
          title={bp.title}
          className={cx(s.segment, s.tabSegment)}
          onClick={() => onChange(bp.name)}
        >
          {bp.name}
          {bp.marked ? <span aria-hidden className={s.dot} /> : null}
        </button>
      ))}
    </div>
  )
}

/* ---- Toggles -------------------------------------------------------------- */

/** A square bordered icon toggle. `tint` washes accent when pressed; `solid` fills it. */
export function ToggleIconButton({
  label, pressed, size = 'md', tone = 'solid', children, ...rest
}: {
  /** Accessible name and tooltip. */
  label: string
  pressed: boolean
  size?: 'sm' | 'md'
  tone?: 'tint' | 'solid'
  children: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'aria-label' | 'aria-pressed'>) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      className={cx(s.toggle, size === 'sm' ? s.toggleSm : s.toggleMd, tone === 'tint' ? s.tint : s.solid)}
      {...rest}
    >
      {children}
    </button>
  )
}

/** Min / Max beside a size field. `set` when a value is declared; `open` while its popover shows. */
export function ConstraintToggle({
  open, set, children, ...rest
}: {
  open: boolean
  set: boolean
  children: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'aria-pressed'>) {
  return (
    <button type="button" aria-pressed={open} className={cx(s.constraint, set && s.constraintSet)} {...rest}>
      {children}
      {set && !open ? <span aria-hidden className={s.constraintDot} /> : null}
    </button>
  )
}

/* ---- Dropdowns ------------------------------------------------------------ */

/** Positioning context for an AnchoredPanel. Holds the ref used for outside-click checks. */
export const Anchor = forwardRef<HTMLDivElement, { fullWidth?: boolean; children: ReactNode }>(function Anchor(
  { fullWidth, children },
  ref,
) {
  return <div ref={ref} className={cx(s.anchor, fullWidth && s.anchorFull)}>{children}</div>
})

/** The popover surface, dropped 4px below its Anchor. Stays in the DOM tree, so it works under canvas zoom. */
export function AnchoredPanel({
  stretch, align = 'start', maxHeight, onMouseDown, children,
}: {
  /** Match the anchor's width instead of sizing to content. */
  stretch?: boolean
  /** Which anchor edge the panel lines up with. Use `end` for a field at the right of a narrow container. */
  align?: 'start' | 'end'
  maxHeight?: Length
  onMouseDown?: (e: MouseEvent<HTMLDivElement>) => void
  children: ReactNode
}) {
  return (
    <div className={cx(s.anchored, stretch && s.anchoredStretch, align === 'end' && s.anchoredEnd)} onMouseDown={onMouseDown}>
      <PopoverSurface maxHeight={maxHeight}>{children}</PopoverSurface>
    </div>
  )
}

/** The button that opens a custom select: value on the left, extras and a chevron on the right. */
export function PickerTrigger({
  open, trailing, children, ...rest
}: {
  open: boolean
  /** Before the chevron (a Default badge). */
  trailing?: ReactNode
  children: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'aria-expanded'>) {
  return (
    <button type="button" aria-expanded={open} className={s.trigger} {...rest}>
      <span className={s.triggerValue}>{children}</span>
      <span className={s.triggerEnd}>
        {trailing}
        <span className={s.chevron} aria-hidden><ChevronDownIcon /></span>
      </span>
    </button>
  )
}

/* ---- Linked items --------------------------------------------------------- */

/** A recessed row for a linked object: click the text to open it, × to unlink. */
export function LinkedItem({
  title, meta, onOpen, onRemove, removeLabel,
}: {
  title: ReactNode
  meta?: ReactNode
  onOpen: () => void
  onRemove: () => void
  removeLabel: string
}) {
  return (
    <div className={s.linked}>
      <button type="button" className={s.linkedOpen} onClick={onOpen}>
        <div className={s.linkedTitle}>{title}</div>
        {meta ? <div className={s.linkedMeta}>{meta}</div> : null}
      </button>
      <IconButton label={removeLabel} onClick={onRemove}>×</IconButton>
    </div>
  )
}

/** An element reference, `<tag> @ context`, that jumps to the element when clicked. */
export function ElementChip({
  element, context, ...rest
}: {
  element: string
  context: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'children'>) {
  return (
    <button type="button" className={s.elementChip} {...rest}>
      <code className={s.elementChipCode}>&lt;{element}&gt;</code>
      <span className={s.elementChipAt}>@</span>
      <span>{context}</span>
    </button>
  )
}
