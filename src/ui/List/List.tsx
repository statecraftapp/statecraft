import type { ReactNode } from 'react'
import { cx } from '../cx'
import { space, type FontSize, type Space, toneColor, type Tone } from '../tokens'
import s from './List.module.css'

/** A bulleted, numbered or unmarked list. Pass `ListItem`s as children. */
export function List({
  marker = 'bullet', gap = 1, size, tone, loose, mono, children,
}: {
  marker?: 'bullet' | 'number' | 'none'
  gap?: Space
  size?: FontSize
  tone?: Tone
  /** Roomier line height (1.7) for a short feature list. */
  loose?: boolean
  /** Monospace items (file paths). */
  mono?: boolean
  children: ReactNode
}) {
  const As = marker === 'number' ? 'ol' : 'ul'
  return (
    <As
      className={cx(s.list, marker === 'none' && s.none, loose && s.loose)}
      style={{ gap: space(gap), fontSize: size && `var(--fs-${size})`, color: tone && toneColor[tone], fontFamily: mono ? 'var(--font-mono)' : undefined }}
    >
      {children}
    </As>
  )
}

export function ListItem({ children }: { children: ReactNode }) {
  return <li className={s.item}>{children}</li>
}
