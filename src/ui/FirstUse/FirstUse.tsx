import type { ReactNode } from 'react'
import { Button } from '../Button/Button'
import { GroupedRow } from '../GroupedList/GroupedList'
import s from './FirstUse.module.css'

// First use (`/w/$workspaceId/start`) is a full-screen flow outside the app's
// IA. These are the pieces only it uses: the centred step column with its
// large title, the tappable source row, and the note that hangs under a row.

/** One first-use step: a centred column with an optional Back, a large title and a lede. */
export function FirstUseStep({
  heading, lede, onBack, width = 560, children,
}: {
  /** Omit when the body carries its own title (the library preview). */
  heading?: ReactNode
  lede?: ReactNode
  onBack?: () => void
  /** Column width in pixels; capped at the viewport. */
  width?: number
  children: ReactNode
}) {
  return (
    <div className={s.step}>
      <div className={s.column} style={{ width }}>
        {onBack ? (
          <span className={s.back}>
            <Button variant="ghost" size="sm" onClick={onBack}>
              ← Back
            </Button>
          </span>
        ) : null}
        {heading ? <h1 className={s.heading}>{heading}</h1> : null}
        {lede ? <p className={s.lede}>{lede}</p> : null}
        {children}
      </div>
    </div>
  )
}

/**
 * A source or door: a tile, a title, a status line and a chevron. A thin
 * `GroupedRow`, so put it inside a `GroupedList`. With `onClick` it is a
 * button; without, it is a static summary of the source already picked.
 */
export function ChoiceRow({
  mark, title, status, trailing, onClick, disabled,
}: {
  /** The row's lead: an `IconTile` holding the source's mark. */
  mark?: ReactNode
  title: ReactNode
  status?: ReactNode
  /** At the end of the row: a "Connected" tag, "Not connected". */
  trailing?: ReactNode
  onClick?: () => void
  disabled?: boolean
}) {
  return (
    <GroupedRow lead={mark} title={title} status={status} trailing={trailing} onClick={onClick} disabled={disabled} />
  )
}

/** A quiet line under a `GroupedList` of `ChoiceRow`s, aligned with their titles. */
export function ChoiceNote({ children }: { children: ReactNode }) {
  return <p className={s.note}>{children}</p>
}

/** A local path shown beside the control that chose it. Breaks anywhere rather than overflowing. */
export function FolderPath({ children }: { children: ReactNode }) {
  return <code className={s.path}>{children}</code>
}
