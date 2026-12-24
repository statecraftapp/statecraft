import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import { PopoverSurface } from '../Popover/Popover'
import { Eyebrow } from '../Text/Text'
import s from './Menu.module.css'

/** A list of menu rows on the popover surface, for a menu that is rendered in place. */
export function MenuPanel({
  label, material = 'solid', children,
}: { label?: string; material?: 'solid' | 'glass'; children: ReactNode }) {
  return (
    <PopoverSurface material={material}>
      <div role="menu" aria-label={label} className={s.list}>{children}</div>
    </PopoverSurface>
  )
}

export type MenuItemProps = {
  icon?: ReactNode
  /** Secondary line under the label. */
  description?: ReactNode
  /** Right-aligned extra: a tick, a shortcut, a status. */
  trailing?: ReactNode
  tone?: 'neutral' | 'danger' | 'muted'
  asChild?: boolean
  children: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style'>

/** One menu row. Hover is CSS, so the menu does not re-render on pointer move. */
export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(function MenuItem(
  { icon, description, trailing, tone = 'neutral', asChild, type, role = 'menuitem', children, ...rest },
  ref,
) {
  const className = cx(s.item, tone !== 'neutral' && s[tone], !!description && s.withDescription)
  if (asChild) {
    return <Slot ref={ref} role={role} className={className} {...rest}>{children}</Slot>
  }
  return (
    <button ref={ref} role={role} type={type ?? 'button'} className={className} {...rest}>
      {icon ? <span className={s.itemIcon}>{icon}</span> : null}
      <span className={s.itemText}>
        <span>{children}</span>
        {description ? <span className={s.itemDescription}>{description}</span> : null}
      </span>
      {trailing ? <span className={s.trailing}>{trailing}</span> : null}
    </button>
  )
})

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className={s.label}><Eyebrow>{children}</Eyebrow></div>
}

export function MenuSeparator() {
  return <div role="separator" className={s.separator} />
}
