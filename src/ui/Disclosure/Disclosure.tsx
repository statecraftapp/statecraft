import type { ReactNode } from 'react'
import s from './Disclosure.module.css'

/** Native show/hide: a summary line that reveals more. Controlled with `open` + `onOpenChange`. */
export function Disclosure({
  summary, meta, defaultOpen, open, onOpenChange, marker = true, children,
}: {
  summary: ReactNode
  /** Right-aligned beside the summary (a count, a hint). */
  meta?: ReactNode
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** The ▸/▾ marker. Off when the summary carries its own (an arrow, a chevron). */
  marker?: boolean
  children: ReactNode
}) {
  return (
    <details
      open={open ?? defaultOpen}
      onToggle={onOpenChange ? (e) => onOpenChange((e.currentTarget as HTMLDetailsElement).open) : undefined}
    >
      <summary className={marker ? `${s.summary} ${s.marked}` : s.summary}>
        <span>{summary}</span>
        {meta ? <span className={s.meta}>{meta}</span> : null}
      </summary>
      <div className={s.body}>{children}</div>
    </details>
  )
}
