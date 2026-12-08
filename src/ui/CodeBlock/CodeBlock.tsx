import type { ReactNode } from 'react'
import { cx } from '../cx'
import type { Length } from '../tokens'
import s from './CodeBlock.module.css'

/** Preformatted code or config: a CI snippet, a manifest excerpt. Scrolls sideways rather than wrapping unless `wrap`. */
export function CodeBlock({
  size = 'regular', wrap, maxHeight, children,
}: {
  size?: 'regular' | 'sm'
  wrap?: boolean
  /** Cap the height and scroll (a long tool payload). */
  maxHeight?: Length
  children: ReactNode
}) {
  return (
    <pre className={cx(s.code, size === 'sm' && s.sm, wrap && s.wrap)} style={maxHeight === undefined ? undefined : { maxHeight, overflowY: 'auto' }}>
      {children}
    </pre>
  )
}
