import { createContext, useContext, type MouseEvent, type ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import { space, type Space } from '../tokens'
import s from './Table.module.css'

const Grid = createContext<{ columns: string; gap?: string }>({ columns: '1fr' })

/**
 * A ruled list laid out on a shared grid: members, tokens, invoices.
 * `columns` is a CSS grid-template-columns value that every row inherits.
 */
export function Table({
  columns, gap, label, children,
}: {
  columns: string
  /** Space between columns. Defaults to 4 (16px). */
  gap?: Space
  label?: string
  children: ReactNode
}) {
  return (
    <Grid.Provider value={{ columns, gap: gap === undefined ? undefined : space(gap) }}>
      <div role="table" aria-label={label} className={s.table}>{children}</div>
    </Grid.Provider>
  )
}

export function TableRow({
  header, onClick, asChild, tone = 'neutral', children,
}: {
  header?: boolean
  /** Makes the whole row clickable, with a hover fill. */
  onClick?: (e: MouseEvent<HTMLElement>) => void
  /** Render a child element (a router Link) as the row. Its own children become the cells. */
  asChild?: boolean
  /** `accent` tints a row that needs attention, `warning` one with a problem; `muted` dims a finished or cancelled one. */
  tone?: 'neutral' | 'accent' | 'warning' | 'muted'
  children: ReactNode
}) {
  const { columns, gap } = useContext(Grid)
  const Comp = asChild ? Slot : 'div'
  return (
    <Comp
      role="row"
      className={cx(s.row, header && s.header, (onClick || asChild) && s.interactive, tone !== 'neutral' && s[tone])}
      style={{ ['--columns' as string]: columns, gap }}
      onClick={onClick}
    >
      {children}
    </Comp>
  )
}

/** One cell. Content sits at the start; `align="end"` pushes it to the end (a kebab). */
export function TableCell({ align = 'start', header, children }: { align?: 'start' | 'end'; header?: boolean; children?: ReactNode }) {
  return <div role={header ? 'columnheader' : 'cell'} className={cx(s.cell, align === 'end' && s.end)}>{children}</div>
}
