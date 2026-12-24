import type { ReactNode } from 'react'
import { cx } from '../cx'
import s from './KeyValueGrid.module.css'

export type KeyValueItem = { label: ReactNode; value: ReactNode; mono?: boolean }

/**
 * Label and value pairs in ruled cells: a run's detected config, an account's
 * details. Sits flush inside a raised `Card`.
 */
export function KeyValueGrid({ items, columns = 2 }: { items: KeyValueItem[]; columns?: 1 | 2 }) {
  const lastRowStart = items.length - (items.length % columns || columns)
  return (
    <dl className={cx(s.grid, columns === 1 && s.one)}>
      {items.map((item, i) => (
        <div
          key={i}
          className={cx(
            s.cell,
            columns === 2 && i % 2 === 0 && s.ruledEnd,
            i >= lastRowStart && s.lastRow,
          )}
        >
          <dt className={s.label}>{item.label}</dt>
          <dd className={cx(s.value, item.mono && s.mono)}>{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}
