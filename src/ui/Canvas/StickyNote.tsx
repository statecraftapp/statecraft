import { forwardRef, type HTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { cx } from '../cx'
import s from './StickyNote.module.css'

type DivProps = Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'>

/**
 * A sticky note at canvas coordinates. Position, size and the paper colours are
 * note data (or a live drag), so they arrive as props.
 */
export function StickyNoteCard({
  x, y, width, height, paper, edge, selected, editing, children, ...rest
}: {
  x: number
  y: number
  width: number
  height: number
  /** Paper fill and its edge colour, from the note's palette entry. */
  paper: string
  edge: string
  selected?: boolean
  editing?: boolean
  children: ReactNode
} & DivProps) {
  return (
    <div
      className={cx(s.note, selected && s.selected, editing && s.editing)}
      style={{ left: x, top: y, width, height, ['--note-paper' as string]: paper, ['--note-edge' as string]: edge }}
      {...rest}
    >
      {children}
    </div>
  )
}

/** The note's text, or a faded prompt when it is empty. */
export function StickyNoteText({ placeholder, children }: { placeholder: ReactNode; children?: ReactNode }) {
  return <div className={s.text}>{children || <span className={s.placeholder}>{placeholder}</span>}</div>
}

export const StickyNoteTextarea = forwardRef<HTMLTextAreaElement, Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className' | 'style'>>(
  function StickyNoteTextarea(props, ref) {
    return <textarea ref={ref} className={s.textarea} {...props} />
  },
)

/** The author line under a rule, in the note's edge colour. */
export function StickyNoteSignature({ children }: { children: ReactNode }) {
  return <div className={s.signature}>{children}</div>
}

/** Bottom-right resize grip on a selected note. */
export function StickyNoteResizeHandle(props: DivProps & { 'data-sticky-control'?: boolean }) {
  return <div className={s.resizeHandle} {...props} />
}
