import type { ReactNode } from 'react'
import { IconButton } from '../Button/Button'
import { cx } from '../cx'
import s from './StatusStrip.module.css'

/** A quiet, single-line inline status bar for background events (e.g. disk sync notices). */
export function StatusStrip({
  tone = 'neutral',
  title,
  note,
  actions,
  onDismiss,
  dismissLabel = 'Dismiss',
  role = 'status',
}: {
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'error'
  title: ReactNode
  note?: ReactNode
  actions?: ReactNode
  onDismiss?: () => void
  dismissLabel?: string
  role?: 'status' | 'alert'
}) {
  return (
    <div
      className={cx(s.strip, tone !== 'neutral' && s[tone])}
      role={role}
    >
      <span aria-hidden className={s.dot} />
      <div className={s.body}>
        <span className={s.title}>{title}</span>
        {note ? <span className={s.note}>{note}</span> : null}
      </div>
      {actions ? <div className={s.actions}>{actions}</div> : null}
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
