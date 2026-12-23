import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconButton } from '../Button/Button'
import { cx } from '../cx'
import { space, type Length, type Space } from '../tokens'
import s from './Modal.module.css'

/** The open dialogs, newest last. Keys go to the newest only. */
const open: { element: HTMLElement; close: () => void }[] = []

const FOCUSABLE = 'a[href], button, input, select, textarea, iframe, [tabindex], [contenteditable="true"]'

function tabStops(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0,
  )
}

function onKeyDown(e: KeyboardEvent) {
  const top = open[open.length - 1]
  // A menu inside the dialog handles its own Escape.
  if (!top || e.defaultPrevented) return
  if (e.key === 'Escape') {
    e.stopPropagation()
    top.close()
    return
  }
  if (e.key !== 'Tab') return
  const at = document.activeElement
  const inside = top.element.contains(at)
  // Focus in a menu opened from the dialog, which is drawn outside it.
  if (!inside && at !== document.body) return
  const stops = tabStops(top.element)
  if (stops.length === 0) {
    e.preventDefault()
    top.element.focus()
    return
  }
  const first = stops[0]
  const last = stops[stops.length - 1]
  if (!inside || (e.shiftKey ? at === first || at === top.element : at === last)) {
    e.preventDefault()
    ;(e.shiftKey ? last : first).focus()
  }
}

/**
 * Centred dialog with a header, Escape-to-close and click-scrim-to-close.
 * Focus moves in, stays in while it is open, and goes back when it closes.
 * Portals to `document.body`; the tokens live on `:root`, so they resolve there.
 */
export function Modal({
  title, description, onClose, onSubmit, width = 480, dismissable = true, padding, footer, tone = 'neutral', align = 'center', variant = 'panel', closeButton, headerAccessory, layer = 'default', children,
}: {
  /**
   * `panel`: grey, compact title bar with a rule and ×. `sheet`: white, a larger
   * title and description in the body flow; for a form that is the whole task.
   */
  variant?: 'panel' | 'sheet'
  /** Show the × on a sheet too (panels always have it when dismissable). */
  closeButton?: boolean
  /** Right of the title, before the × (a status chip, a step count). */
  headerAccessory?: ReactNode
  /** `system` sits above all app chrome and other dialogs (a first-run gate in the desktop app). */
  layer?: 'default' | 'system'
  /** `danger` for a destructive confirmation: red title and edge. */
  tone?: 'neutral' | 'danger'
  /** `top` anchors the dialog near the top, so it does not jump as its body grows. */
  align?: 'center' | 'top'
  title: ReactNode
  /** One line under the title. */
  description?: ReactNode
  onClose: () => void
  /** Makes the dialog a form: Enter in a field submits, and a `type="submit"` footer button works. */
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void
  width?: Length
  /** When false, only an action in the body can close it (no Escape, scrim or ×). */
  dismissable?: boolean
  /** Body padding. 0 for a body that lays out its own edges. Defaults to 5 (panel) or 6 (sheet). */
  padding?: Space
  /** Right-aligned actions under a rule. */
  footer?: ReactNode
  children: ReactNode
}) {
  const dialogRef = useRef<HTMLElement>(null)
  const [openedFrom] = useState(() => document.activeElement)
  const close = useRef(() => {})
  useEffect(() => {
    close.current = () => { if (dismissable) onClose() }
  }, [onClose, dismissable])

  useEffect(() => {
    const element = dialogRef.current
    if (!element) return
    const entry = { element, close: () => close.current() }
    if (open.length === 0) window.addEventListener('keydown', onKeyDown)
    open.push(entry)
    // A field with autoFocus already has it.
    if (!element.contains(document.activeElement)) element.focus()
    return () => {
      open.splice(open.indexOf(entry), 1)
      if (open.length === 0) window.removeEventListener('keydown', onKeyDown)
      const at = document.activeElement
      const lost = !at || at === document.body
      if (lost && openedFrom instanceof HTMLElement && openedFrom.isConnected) openedFrom.focus()
    }
  }, [openedFrom])

  const Dialog = onSubmit ? 'form' : 'div'
  const pressedScrim = useRef(false)
  const titleId = useId()
  const descriptionId = useId()
  return createPortal(
    <div
      className={cx(s.scrim, align === 'top' && s.top, variant === 'sheet' && s.scrimSoft, layer === 'system' && s.system)}
      // Dismiss only when the press both starts and ends on the scrim, so a
      // text-selection drag out of the dialog does not close it.
      onPointerDown={(e) => { pressedScrim.current = e.target === e.currentTarget }}
      onClick={(e) => { if (dismissable && pressedScrim.current && e.target === e.currentTarget) onClose() }}
    >
      <Dialog
        ref={dialogRef as never}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        className={cx(s.dialog, s[variant], tone === 'danger' && s.danger)}
        style={{ width }}
        // Portalled, but React events still bubble to React ancestors (a clickable row).
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit ? (e: FormEvent<HTMLElement>) => { e.preventDefault(); onSubmit(e as FormEvent<HTMLFormElement>) } : undefined}
      >
        <div className={s.header}>
          <div className={s.heading}>
            <h3 id={titleId} className={s.title}>{title}</h3>
            {description ? <p id={descriptionId} className={s.description}>{description}</p> : null}
          </div>
          {headerAccessory}
          {dismissable && (variant === 'panel' || closeButton) ? (
            <IconButton label="Close" onClick={onClose}>
              <span className={s.close}>×</span>
            </IconButton>
          ) : null}
        </div>
        <div className={s.body} style={{ padding: space(padding ?? (variant === 'sheet' ? 6 : 5)) }}>{children}</div>
        {footer ? <div className={s.footer}>{footer}</div> : null}
      </Dialog>
    </div>,
    document.body,
  )
}
