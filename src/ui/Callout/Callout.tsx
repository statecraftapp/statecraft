import type { ReactNode } from 'react'
import { IconButton } from '../Button/Button'
import { cx } from '../cx'
import s from './Callout.module.css'

/** A tinted card announcing an outcome: an opened PR, a published design system, a failed run. */
export function Callout({
  tone = 'success', size = 'regular', icon, title, meta, note, actions, onDismiss, dismissLabel = 'Dismiss',
}: {
  tone?: 'success' | 'accent' | 'error' | 'warning'
  /** `sm` is a compact inline notice: tighter padding, regular-weight title. */
  size?: 'regular' | 'sm'
  icon?: ReactNode
  title: ReactNode
  /** Mono fact line under the title. */
  meta?: ReactNode
  note?: ReactNode
  actions?: ReactNode
  /** Shows a close button in the top-right corner. */
  onDismiss?: () => void
  /** Accessible name for the close button. */
  dismissLabel?: string
}) {
  return (
    <div className={cx(s.callout, s[tone], size === 'sm' && s.sm)} role={tone === 'error' ? 'alert' : undefined}>
      {icon ? <div className={s.icon}>{icon}</div> : null}
      <div className={s.body}>
        <div className={s.title}>{title}</div>
        {meta ? <div className={s.meta}>{meta}</div> : null}
        {note ? <div className={s.note}>{note}</div> : null}
        {actions ? <div className={s.actions}>{actions}</div> : null}
      </div>
      {onDismiss ? (
        <div className={s.dismiss}>
          <IconButton label={dismissLabel} size="sm" onClick={onDismiss}>
            <span className={s.dismissMark}>×</span>
          </IconButton>
        </div>
      ) : null}
    </div>
  )
}

export function ErrorBlock({ message, hint }: { message: ReactNode; hint?: ReactNode }) {
  return (
    <div className={s.errorBlock} role="alert">
      <strong className={s.errorLabel}>Error:</strong> {message}
      {hint ? <div className={s.errorHint}>{hint}</div> : null}
    </div>
  )
}
