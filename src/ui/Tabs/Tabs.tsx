import type { ReactNode } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cx } from '../cx'
import { CountBadge } from '../Badge/Badge'
import s from './Tabs.module.css'

export type TabOption<T extends string> = {
  value: T
  label: ReactNode
  count?: number
  disabled?: boolean
  title?: string
}

/**
 * Underline tabs. `page` is the admin-page size with "(n)" counts; `panel` is
 * the compact editor-panel size with a count chip. Wrap in `TabStrip` for the
 * hairline the underline sits on.
 */
export function Tabs<T extends string>({
  value, options, onChange, size = 'page', label,
}: {
  value: T
  options: ReadonlyArray<TabOption<T>>
  onChange: (value: T) => void
  size?: 'page' | 'panel'
  /** Accessible name for the tab list. */
  label?: string
}) {
  return (
    <div role="tablist" aria-label={label} className={cx(s.list, s[size])}>
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            title={opt.title}
            className={s.tab}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
            {typeof opt.count === 'number' ? (
              size === 'page'
                ? <span className={s.count}>({opt.count})</span>
                : opt.count > 0 ? <CountBadge count={opt.count} active={active} /> : null
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

export function TabStrip({ children }: { children: ReactNode }) {
  return <div className={s.strip}>{children}</div>
}

/**
 * Navigation tabs where each tab is a link (account sections). Pass router
 * Links as `TabLink` children so middle-click and the address bar work.
 */
export function TabLinks({ size = 'page', label, children }: { size?: 'page' | 'panel' | 'nav'; label?: string; children: ReactNode }) {
  return <nav aria-label={label} className={cx(s.list, s[size])}>{children}</nav>
}

export function TabLink({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <Slot className={cx(s.tab, s.link)} aria-current={active ? 'page' : undefined}>
      {children}
    </Slot>
  )
}
