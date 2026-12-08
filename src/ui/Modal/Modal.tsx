import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconButton } from '../Button/Button'
import { cx } from '../cx'
import { space, type Length, type Space } from '../tokens'
import s from './Modal.module.css'

/**
 * Centred dialog with a header, Escape-to-close and click-scrim-to-close.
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
  useEffect(() => {
    if (!dismissable) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, dismissable])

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
