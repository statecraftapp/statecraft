import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import s from './Button.module.css'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'link'

export type ButtonProps = {
  variant?: ButtonVariant
  size?: 'regular' | 'sm'
  /** `danger` on a `ghost` or `link` button: a destructive action drawn as red text (Delete transition). */
  tone?: 'neutral' | 'danger'
  fullWidth?: boolean
  /** Style a child element instead — `<Button asChild><Link to="…">Open</Link></Button>`. */
  asChild?: boolean
  children?: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style'>

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'regular', tone = 'neutral', fullWidth, asChild, type, children, ...rest },
  ref,
) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      ref={ref}
      type={asChild ? undefined : (type ?? 'button')}
      className={cx(s.button, s[variant], size === 'sm' && s.sm, fullWidth && s.fullWidth, tone === 'danger' && s.toneDanger)}
      {...rest}
    >
      {children}
    </Comp>
  )
})

export type IconButtonProps = {
  /** Accessible name. Also the tooltip unless `title` is set. */
  label: string
  size?: 'regular' | 'sm'
  /** Pressed / open state — draws the hover fill. */
  active?: boolean
  /** `danger` for a destructive action (revoke, delete). */
  tone?: 'neutral' | 'danger'
  asChild?: boolean
  children: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'aria-label'>

/** A square, borderless button holding one icon. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = 'regular', active, tone = 'neutral', asChild, title, type, children, ...rest },
  ref,
) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      ref={ref}
      type={asChild ? undefined : (type ?? 'button')}
      aria-label={label}
      title={title ?? label}
      aria-pressed={active}
      className={cx(s.icon, size === 'sm' && s.iconSm, active && s.iconActive, tone === 'danger' && s.iconDanger)}
      {...rest}
    >
      {children}
    </Comp>
  )
})
