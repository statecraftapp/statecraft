import type { ReactNode } from 'react'
import { cx } from '../cx'
import { Icon } from '../Icon/Icon'
import s from './OptionCard.module.css'

/**
 * A card you select. With `control` (a `Checkbox`) it is a label, so the whole
 * card toggles it: several can be chosen. With `onSelect` it is a button that
 * reports its state: one of a set (a mode). `indicator` draws a radio or a
 * checkbox at the start, so the choice reads as one without a separate control.
 */
export function OptionCard({
  selected, onSelect, control, indicator, onPanel, grow, children,
}: {
  selected: boolean
  onSelect?: () => void
  /** A leading checkbox, aligned with the first line. */
  control?: ReactNode
  /** Draw a radio (one of a set) or checkbox (any number) at the start. */
  indicator?: 'radio' | 'checkbox'
  /** Sits on a recessed panel, so the card takes the page surface. */
  onPanel?: boolean
  /** Share a row's width equally with its siblings. */
  grow?: boolean
  children: ReactNode
}) {
  const className = cx(s.card, onPanel && s.onPanel, selected && s.selected, grow && s.grow)
  if (control) {
    return (
      <label className={className}>
        <span className={s.control}>{control}</span>
        <span className={s.body}>{children}</span>
      </label>
    )
  }
  const mark = indicator ? (
    <span aria-hidden className={cx(s.indicator, s[indicator], selected && s.on)}>
      {indicator === 'checkbox' && selected ? <Icon name="check" size={13} strokeWidth={3} /> : null}
    </span>
  ) : null
  return (
    <button
      type="button"
      className={className}
      onClick={onSelect}
      role={indicator === 'radio' ? 'radio' : indicator === 'checkbox' ? 'checkbox' : undefined}
      aria-checked={indicator ? selected : undefined}
      aria-pressed={indicator ? undefined : selected}
    >
      {mark}
      <span className={s.body}>{children}</span>
    </button>
  )
}
