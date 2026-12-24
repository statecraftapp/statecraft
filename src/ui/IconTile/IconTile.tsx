import type { ReactNode } from 'react'
import { cx } from '../cx'
import s from './IconTile.module.css'

/**
 * A square tile holding one icon or brand mark. `inverse` is the solid
 * near-black tile for a brand mark (GitHub), flipped to near-white in dark.
 * `well` is a borderless grey tile for a row's lead icon. `tint` is a borderless
 * accent-tinted tile with an accent icon (a journey run). Those three scale
 * their corner radius with the size (9px at 36, 13px at 52).
 */
export function IconTile({
  size = 34, tone = 'neutral', children,
}: {
  size?: number
  tone?: 'neutral' | 'accent' | 'muted' | 'inverse' | 'well' | 'tint'
  children: ReactNode
}) {
  const scaled = tone === 'inverse' || tone === 'well' || tone === 'tint'
  return (
    <span
      aria-hidden
      className={cx(s.tile, tone !== 'neutral' && s[tone])}
      style={{ width: size, height: size, borderRadius: scaled ? Math.round(size / 4) : undefined }}
    >
      {children}
    </span>
  )
}
