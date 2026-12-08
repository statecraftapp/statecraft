import type { ReactNode } from 'react'
import s from './SegmentedControl.module.css'

/** A row of mutually exclusive pill options: a filter, a view mode. */
export function SegmentedControl<T extends string>({
  value, options, onChange, label,
}: {
  value: T
  options: ReadonlyArray<{ value: T; label: ReactNode }>
  onChange: (value: T) => void
  label: string
}) {
  return (
    <div role="radiogroup" aria-label={label} className={s.group}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={s.option}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
