import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { cx } from '../cx'
import { StatusIcon, type StatusIconStatus } from '../Tag/Tag'
import s from './StatusGrid.module.css'

const spoken: Record<StatusIconStatus, string> = {
  ok: 'Renders', warning: 'Warning', error: 'Failed', pending: 'Not checked yet', off: 'Excluded',
}

export type StatusCellProps = {
  name: ReactNode
  /** One short line under the name: a category, a count. */
  detail?: ReactNode
  status: StatusIconStatus
  /** Replaces the status icon: a checkbox, a count. */
  trailing?: ReactNode
  /** What the icon says to a screen reader. Defaults by status ("Renders"). */
  statusLabel?: string
  /** @internal set by StatusGrid. */
  lastRow?: boolean
  /** @internal set by StatusGrid. */
  rowEnd?: boolean
}

/** One item in a StatusGrid. A warning or error colours the name; `off` fades it. */
export function StatusCell({ name, detail, status, trailing, statusLabel, lastRow, rowEnd }: StatusCellProps) {
  return (
    <div role="listitem" className={cx(s.cell, s[status], lastRow && s.lastRow, rowEnd && s.rowEnd)}>
      <div className={s.text}>
        <div className={s.name}>{name}</div>
        {detail ? <div className={s.detail}>{detail}</div> : null}
      </div>
      {trailing ?? (status === 'off' ? null : <StatusIcon status={status} label={statusLabel ?? spoken[status]} />)}
    </div>
  )
}

/** A ruled grid of named items with a status each: a design system's components. */
export function StatusGrid({ columns = 4, children }: { columns?: 2 | 3 | 4; children: ReactNode }) {
  const cells = Children.toArray(children).filter(isValidElement) as ReactElement<StatusCellProps>[]
  const lastRowStart = cells.length - (cells.length % columns || columns)
  return (
    <div role="list" className={s.grid} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {cells.map((cell, i) =>
        cloneElement(cell, { lastRow: i >= lastRowStart, rowEnd: (i + 1) % columns === 0 }),
      )}
    </div>
  )
}
