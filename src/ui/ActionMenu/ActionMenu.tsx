import type { ReactNode } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { cx } from '../cx'
import { IconButton } from '../Button/Button'
import s from './ActionMenu.module.css'
import row from '../Menu/Menu.module.css'
import surface from '../Popover/Popover.module.css'

export type Action =
  | {
      label: string
      onSelect: () => void
      /** Destructive: drawn in the danger colour. */
      danger?: boolean
      disabled?: boolean
      /** Makes the menu a single-choice list; the checked item shows a tick. */
      checked?: boolean
    }
  | { separator: true }

function Dots() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <circle cx="8" cy="3" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="8" cy="13" r="1.4" />
    </svg>
  )
}

/** A "More actions" kebab that opens a short list. Keyboard and focus come from Radix. */
function Chevron() {
  return (
    <svg width="10" height="6" viewBox="0 0 10 6" fill="none" aria-hidden>
      <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

/**
 * A short list behind a trigger. By default the trigger is a "More actions"
 * kebab; pass `triggerLabel` for a labelled button instead (a filter). Keyboard
 * and focus come from Radix.
 */
export function ActionMenu({
  actions, label = 'More actions', disabled, trigger, triggerLabel, align = 'end', maxHeight,
}: {
  actions: Action[]
  /** Accessible name of the kebab. */
  label?: string
  disabled?: boolean
  /** Replaces the kebab icon. */
  trigger?: ReactNode
  /** A labelled filter button (recessed fill, chevron) in place of the kebab. */
  triggerLabel?: ReactNode
  align?: 'start' | 'end'
  /** Scroll a long list past this height. */
  maxHeight?: number
}) {
  const off = disabled || actions.length === 0
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild disabled={off}>
        {triggerLabel ? (
          <button type="button" className={s.filterTrigger} disabled={off}>{triggerLabel}<Chevron /></button>
        ) : (
          <IconButton label={label} disabled={off}>{trigger ?? <Dots />}</IconButton>
        )}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={surface.surface} align={align} sideOffset={4} style={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}>
          {actions.map((a, i) =>
            'separator' in a ? (
              <DropdownMenu.Separator key={`sep-${i}`} className={row.separator} />
            ) : a.checked !== undefined ? (
              <DropdownMenu.CheckboxItem
                key={a.label}
                className={cx(row.item, a.danger && row.danger)}
                disabled={a.disabled}
                checked={a.checked}
                onSelect={a.onSelect}
              >
                <span className={row.itemText}>{a.label}</span>
                <DropdownMenu.ItemIndicator className={s.check}>✓</DropdownMenu.ItemIndicator>
              </DropdownMenu.CheckboxItem>
            ) : (
              <DropdownMenu.Item
                key={a.label}
                className={cx(row.item, a.danger && row.danger)}
                disabled={a.disabled}
                onSelect={a.onSelect}
              >
                {a.label}
              </DropdownMenu.Item>
            ),
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
