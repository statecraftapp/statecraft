import type { MouseEvent, ReactNode } from 'react'
import { cx } from '../cx'
import s from './Comment.module.css'

/** A comment in a list. Clickable with `onClick`; `warning` marks one whose element is gone. */
export function CommentCard({
  tone = 'accent', onClick, children,
}: { tone?: 'accent' | 'warning'; onClick?: (e: MouseEvent<HTMLDivElement>) => void; children: ReactNode }) {
  return (
    <div className={cx(s.card, tone === 'warning' && s.warning, !!onClick && s.interactive)} onClick={onClick}>
      {children}
    </div>
  )
}

/** One comment in a thread: author, age, text and actions. A `reply` is indented on a rule. */
export function CommentEntry({
  author, time, variant = 'root', actions, children,
}: {
  author: ReactNode
  /** Relative age ("5m ago"). */
  time: ReactNode
  variant?: 'root' | 'reply'
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <div className={cx(variant === 'reply' ? s.reply : s.entry, !!actions && s.withActions)}>
      <div className={s.head}>
        <span className={s.author}>{author}</span>
        <span className={s.time}>{time}</span>
      </div>
      <p className={s.text}>{children}</p>
      {actions ? <div className={s.actions}>{actions}</div> : null}
    </div>
  )
}

/** The numbered pin on a commented element, positioned in its frame's coordinates. */
export function CommentMarker({
  number, x, y, active, onClick,
}: { number: number; x: number; y: number; active?: boolean; onClick?: (e: MouseEvent<HTMLDivElement>) => void }) {
  return (
    <div className={cx(s.pin, active && s.active)} style={{ left: x, top: y }} onClick={onClick}>
      <span className={s.pinNumber}>{number}</span>
    </div>
  )
}
