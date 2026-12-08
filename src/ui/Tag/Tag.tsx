import type { ReactNode } from 'react'
import { cx } from '../cx'
import { Icon, type IconName } from '../Icon/Icon'
import s from './Tag.module.css'

/** A quiet sentence-case chip. Use Badge for an uppercase status label. */
export function Tag({
  tone = 'neutral', outline, capitalize, mono, pill, children,
}: {
  /** A tinted status chip: Live, Error, Draft. */
  tone?: 'neutral' | 'success' | 'warning' | 'error' | 'accent'
  /** Outlined, no fill: a kind or category (npm, live, css). */
  outline?: boolean
  capitalize?: boolean
  /** A monospace chip on a grey well: a file path, a package name. */
  mono?: boolean
  /** A soft rounded pill on a tint, no ring: "Connected" beside a source. */
  pill?: boolean
  children: ReactNode
}) {
  return <span className={cx(s.tag, tone !== 'neutral' && s[`tag-${tone}`], outline && s.outline, capitalize && s.capitalize, mono && s.mono, pill && s.pill)}>{children}</span>
}

/** A coloured dot and a label: Active, Pending, Failed. */
export function StatusDot({
  tone = 'neutral', emphasis, quiet, children,
}: {
  tone?: 'neutral' | 'muted' | 'success' | 'warning' | 'error' | 'accent'
  /** Colour the label too, in medium weight ("Live", "Connected"). */
  emphasis?: boolean
  /** Keep the label grey whatever the tone; only the dot carries colour ("Running"). */
  quiet?: boolean
  children?: ReactNode
}) {
  return (
    <span className={cx(s.status, tone !== 'neutral' && s[tone], emphasis && s.emphasis, quiet && s.quiet)}>
      <span aria-hidden className={s.dot} />
      {children}
    </span>
  )
}

export type StatusIconStatus = 'ok' | 'warning' | 'error' | 'pending' | 'off'

const statusGlyph: Record<StatusIconStatus, IconName | null> = {
  ok: 'circleCheck', warning: 'triangleAlert', error: 'circleX', pending: 'clock', off: null,
}

/**
 * A status as a coloured line icon: renders, throws, failed, not checked yet.
 * `label` is announced in place of the icon, so say what the status means
 * ("Renders", "Not checked yet").
 */
export function StatusIcon({
  status, size = 16, label,
}: {
  status: StatusIconStatus
  size?: number
  label: string
}) {
  const glyph = statusGlyph[status]
  return (
    <span role="img" aria-label={label} className={cx(s.statusIcon, s[`icon-${status}`])}>
      {glyph ? <Icon name={glyph} size={size} /> : null}
    </span>
  )
}
