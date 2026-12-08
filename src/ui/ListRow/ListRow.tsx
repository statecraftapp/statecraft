import type { HTMLAttributes, MouseEvent, ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import { definedStyle } from '../style'
import { space, type Space } from '../tokens'
import s from './ListRow.module.css'

/** One ruled row in a list. Clickable with `onClick`, selectable with `selected`, or a link with `asChild`. */
export function ListRow({
  onClick,
  onDoubleClick,
  selected,
  paddingX,
  asChild,
  children,
  ...rest
}: {
  onClick?: (e: MouseEvent<HTMLElement>) => void
  onDoubleClick?: (e: MouseEvent<HTMLElement>) => void
  selected?: boolean
  paddingX?: Space
  asChild?: boolean
  children: ReactNode
} & Omit<HTMLAttributes<HTMLElement>, 'className' | 'style' | 'onClick' | 'onDoubleClick'>) {
  const Comp = asChild ? Slot : 'div'
  return (
    <Comp
      className={cx(
        s.row,
        (onClick || onDoubleClick || asChild) && s.interactive,
        selected && s.selected,
      )}
      style={definedStyle({
        paddingInline: paddingX === undefined ? undefined : space(paddingX),
      })}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      {...rest}
    >
      {children}
    </Comp>
  )
}
