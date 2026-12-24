import { forwardRef, type AnchorHTMLAttributes, type ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import s from './TextLink.module.css'

/**
 * A link inside running text. Wrap a router Link with `asChild`:
 * `<TextLink asChild><Link to="…">Open project</Link></TextLink>`.
 */
export const TextLink = forwardRef<HTMLAnchorElement, {
  /** `quiet` keeps the surrounding colour and underlines it; `subtle` is secondary text that darkens on hover (breadcrumbs). */
  tone?: 'accent' | 'quiet' | 'subtle'
  asChild?: boolean
  children: ReactNode
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'className' | 'style'>>(function TextLink({ tone = 'accent', asChild, children, ...rest }, ref) {
  const Comp = asChild ? Slot : 'a'
  return <Comp ref={ref} className={cx(s.link, tone !== 'accent' && s[tone])} {...rest}>{children}</Comp>
})
