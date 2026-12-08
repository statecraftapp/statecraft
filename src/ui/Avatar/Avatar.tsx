import { cx } from '../cx'
import s from './Avatar.module.css'

function initials(name?: string | null, email?: string | null): string {
  const src = (name || email || '?').trim()
  const parts = src.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return src.slice(0, 2).toUpperCase()
}

// `\n` in a title attribute renders as a line break: name on top, email below.
function tooltip(name?: string | null, email?: string | null, suffix?: string): string {
  const primary = (name || email || 'Unknown') + (suffix ?? '')
  return email && email !== name ? `${primary}\n${email}` : primary
}

/** A round photo, or initials when there is none. Hover shows name and email. */
export function Avatar({
  name, email, imageUrl, size = 20, tone = 'neutral', tooltipSuffix, singleInitial,
}: {
  name?: string | null
  email?: string | null
  imageUrl?: string | null
  size?: number
  /** Fallback colouring when there is no photo. */
  tone?: 'neutral' | 'accent' | 'pending'
  /** Appended to the name in the tooltip, e.g. " (you)". */
  tooltipSuffix?: string
  /** One initial rather than two (an invite shows the first letter of the email). */
  singleInitial?: boolean
}) {
  const text = singleInitial ? (name || email || '?').trim().charAt(0).toUpperCase() : initials(name, email)
  return (
    <span
      title={tooltip(name, email, tooltipSuffix)}
      className={cx(s.avatar, !imageUrl && tone !== 'neutral' && s[tone])}
      style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.42)) }}
    >
      {imageUrl ? <img className={s.image} src={imageUrl} alt="" referrerPolicy="no-referrer" /> : text}
    </span>
  )
}
