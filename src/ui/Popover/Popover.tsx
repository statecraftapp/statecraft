import type { ReactNode, RefObject } from 'react'
import * as RadixPopover from '@radix-ui/react-popover'
import { cx } from '../cx'
import type { Length } from '../tokens'
import s from './Popover.module.css'

export type PopoverSurfaceProps = {
  /** `glass` for chrome floating over the canvas; `solid` everywhere else. */
  material?: 'solid' | 'glass'
  /** No inner padding, for content that lays out its own edges (a scrolling list with a header). */
  flush?: boolean
  width?: Length
  maxHeight?: Length
  children: ReactNode
}

function surfaceClass(material: 'solid' | 'glass', flush?: boolean) {
  return cx(s.surface, material === 'glass' && s.glass, flush && s.flush)
}

/** The popover surface on its own — for a menu that is always open, or a canvas mock-up. */
export function PopoverSurface({ material = 'solid', flush, width, maxHeight, children }: PopoverSurfaceProps) {
  return <div className={surfaceClass(material, flush)} style={{ width, maxHeight, overflowY: maxHeight ? 'auto' : undefined }}>{children}</div>
}

/**
 * A trigger and a floating panel. Focus, Escape and outside-click come from
 * Radix. Pass the trigger as a single element (it receives the ref).
 */
export function Popover({
  trigger, open, onOpenChange, align = 'end', side = 'bottom', sideOffset = 4, material = 'solid', flush, width, maxHeight, label, anchorRef, children,
}: {
  trigger: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'bottom' | 'left' | 'right'
  sideOffset?: number
  /** Accessible name for the panel. */
  label?: string
  /** Position against this element instead of the trigger (a name beside its chevron). */
  anchorRef?: RefObject<HTMLElement | null>
} & Omit<PopoverSurfaceProps, 'children'> & { children: ReactNode }) {
  return (
    <RadixPopover.Root open={open} onOpenChange={onOpenChange}>
      {anchorRef ? <RadixPopover.Anchor virtualRef={anchorRef as RefObject<HTMLElement>} /> : null}
      <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          aria-label={label}
          className={surfaceClass(material, flush)}
          align={align}
          side={side}
          sideOffset={sideOffset}
          style={{ width, maxHeight, overflowY: maxHeight ? 'auto' : undefined }}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}

/** Wrap a control inside a Popover so activating it closes the panel. */
export const PopoverClose = RadixPopover.Close
