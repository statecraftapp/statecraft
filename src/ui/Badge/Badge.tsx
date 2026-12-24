import type { ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import s from './Badge.module.css'

export type BadgeTone = 'neutral' | 'active' | 'accent' | 'success' | 'warning' | 'error'

/** Uppercase mono status label. */
export function Badge({
  tone = 'neutral', title, asChild, children,
}: {
  tone?: BadgeTone
  title?: string
  /** Style a child link as the badge — `<Badge asChild><a href=…>PR #412</a></Badge>`. */
  asChild?: boolean
  children: ReactNode
}) {
  const Comp = asChild ? Slot : 'span'
  return <Comp className={cx(s.badge, tone !== 'neutral' && s[tone], asChild && s.link)} title={title}>{children}</Comp>
}

/** A number chip — unread comments, items in a queue. */
export function CountBadge({ count, active }: { count: number; active?: boolean }) {
  return <span className={cx(s.badge, s.count, active && s.active)}>{count}</span>
}
