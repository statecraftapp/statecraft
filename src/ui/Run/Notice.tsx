import type { ReactNode } from 'react'
import { cx } from '../cx'
import { Icon, type IconName } from '../Icon/Icon'
import s from './Notice.module.css'

export type NoticeTone = 'accent' | 'success' | 'warning' | 'error'

const defaultIcon: Record<NoticeTone, IconName> = {
  accent: 'layers', success: 'check', warning: 'triangleAlert', error: 'x',
}

/**
 * A message on a white page that needs reading but is not the page's main
 * content: a component that throws, a queued instruction, a read-only
 * workspace on an import form. A white raised card with a round coloured
 * badge. Use Callout for inline notes inside a card or panel.
 */
export function Notice({
  tone, icon, title, children, action,
}: {
  tone: NoticeTone
  icon?: IconName
  /** Bold, first. End it with a full stop: the body runs on after it. */
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className={cx(s.notice, s[tone])}>
      <span aria-hidden className={s.badge}>
        <Icon name={icon ?? defaultIcon[tone]} size={15} strokeWidth={2.6} />
      </span>
      <div className={s.body}>
        <strong className={s.title}>{title}</strong>
        {children ? <> {children}</> : null}
      </div>
      {action ? <div className={s.action}>{action}</div> : null}
    </div>
  )
}
