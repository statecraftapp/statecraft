import type { ReactNode } from 'react'
import { toneColor, type Tone } from '../tokens'
import s from './Spinner.module.css'

/** Indeterminate progress ring in the current text colour. */
export function Spinner({ size = 14, label = 'Loading' }: { size?: number; label?: string }) {
  return <span role="status" aria-label={label} className={s.spinner} style={{ width: size, height: size }} />
}

/** Rotates its child — an icon that should read as in progress. */
export function Spinning({ children }: { children: ReactNode }) {
  return <span className={s.spinning}>{children}</span>
}

/** A soft pulsing dot: an agent is working. */
export function Pulse({ size = 8, tone }: { size?: number; tone?: Tone }) {
  return <span aria-hidden className={s.pulse} style={{ width: size, height: size, color: tone && toneColor[tone] }} />
}
