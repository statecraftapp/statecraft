import { forwardRef, type ReactNode, type Ref } from 'react'
import { Slot, Slottable } from '@radix-ui/react-slot'
import { Card } from '../Card/Card'
import { cx } from '../cx'
import { Icon } from '../Icon/Icon'
import type { Length } from '../tokens'
import s from './GroupedList.module.css'

/**
 * Rows in one raised card, divided by inset hairlines: import sources, build
 * attempts, journeys to pick. Takes the same header and footer slots as Card.
 */
export function GroupedList({
  title, meta, headerAction, footer, maxHeight, children,
}: {
  title?: ReactNode
  meta?: ReactNode
  headerAction?: ReactNode
  footer?: ReactNode
  maxHeight?: Length
  children: ReactNode
}) {
  return (
    <Card tone="raised" title={title} meta={meta} headerAction={headerAction} footer={footer} maxHeight={maxHeight}>
      <div className={s.rows}>{children}</div>
    </Card>
  )
}

export type GroupedRowProps = {
  /** Before the title: an `IconTile`, a checkbox, a status icon. */
  lead?: ReactNode
  title: ReactNode
  /** Grey line under the title. */
  status?: ReactNode
  /** Grey text on the title line, at the end: "~7 states". */
  meta?: ReactNode
  /** Under the status line: key-file chips, a meter. */
  details?: ReactNode
  /** At the end of the row: a Tag, a button, "Not connected". */
  trailing?: ReactNode
  /** Makes the row a button. */
  onClick?: () => void
  /** Render the child element (a router `Link`) as the row. Pass it as the only child. */
  asChild?: boolean
  children?: ReactNode
  disabled?: boolean
  /** A trailing chevron. Defaults to on for a row you can click. */
  chevron?: boolean
  /** Where the hairline above this row starts, in px. Defaults to the text's left edge. */
  inset?: number
  /**
   * `label` makes the whole row toggle the checkbox in `lead` (a journey to
   * pick), with the hover fill of a clickable row.
   */
  as?: 'div' | 'label'
  /** Top-align the lead with the title, for a row with details. */
  alignTop?: boolean
  /** Lead tile size, used to work out the default inset. 36 unless your lead is another size. */
  leadSize?: number
}

/** One row of a GroupedList: at least 56px, a hover fill when it does something. */
export const GroupedRow = forwardRef<HTMLElement, GroupedRowProps>(function GroupedRow(
  {
    lead, title, status, meta, details, trailing, onClick, asChild, children, disabled,
    chevron, inset, alignTop, leadSize = 36, as = 'div',
  },
  ref,
) {
  const interactive = !!onClick || !!asChild || as === 'label'
  const showChevron = chevron ?? (!!onClick || !!asChild)
  const hairline = inset ?? (lead ? 20 + leadSize + 14 : 20)
  const className = cx(s.row, interactive && !disabled && s.interactive, disabled && s.disabled, alignTop && s.top)
  const style = { ['--inset' as string]: `${hairline}px` }
  const body = (
    <>
      {lead ? <span className={s.lead}>{lead}</span> : null}
      <span className={s.main}>
        <span className={s.titleLine}>
          <span className={s.title}>{title}</span>
          {meta ? <span className={s.meta}>{meta}</span> : null}
        </span>
        {status ? <span className={s.status}>{status}</span> : null}
        {details ? <span className={s.details}>{details}</span> : null}
      </span>
      {trailing ? <span className={s.trailing}>{trailing}</span> : null}
      {showChevron ? (
        <span aria-hidden className={s.chevron}>
          <Icon name="chevronRight" size={16} />
        </span>
      ) : null}
    </>
  )
  if (asChild) {
    return (
      <Slot ref={ref} className={className} style={style} aria-disabled={disabled || undefined}>
        <Slottable>{children}</Slottable>
        {body}
      </Slot>
    )
  }
  if (onClick) {
    return (
      <button
        ref={ref as Ref<HTMLButtonElement>}
        type="button"
        className={className}
        style={style}
        onClick={onClick}
        disabled={disabled}
      >
        {body}
      </button>
    )
  }
  if (as === 'label') {
    return (
      <label ref={ref as Ref<HTMLLabelElement>} className={className} style={style}>
        {body}
      </label>
    )
  }
  return (
    <div ref={ref as Ref<HTMLDivElement>} className={className} style={style}>
      {body}
    </div>
  )
})
