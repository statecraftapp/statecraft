import { useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { cx } from '../cx'
import { Icon } from '../Icon/Icon'
import s from './Composer.module.css'

// The handler accepts Cmd or Ctrl, so the label follows the platform.
const SEND_SHORTCUT =
  typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent) ? '⌘↩' : 'Ctrl+Enter'

/**
 * A message box on a grey well with a round send button: a nudge to a running
 * agent, a refinement after it finishes. Grows with its content. ⌘↩ or Ctrl↩
 * sends; ↩ alone makes a new line.
 */
export function Composer({
  placeholder, value, onChange, onSubmit, label, disabled, submitting, error, sendLabel = 'Send', inset,
}: {
  placeholder?: string
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  /** The field's accessible name: "Message to the agent". */
  label: string
  disabled?: boolean
  /** Sending: the button stays disabled until the send resolves. */
  submitting?: boolean
  error?: string | null
  sendLabel?: string
  /**
   * Inside a raised `Card` with a header and `padding={0}`: 4px under the
   * header, 12px from the other edges, as in the activity log.
   */
  inset?: boolean
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const errorId = useId()
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [value])
  const canSend = !disabled && !submitting && value.trim().length > 0
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      if (canSend) onSubmit()
    }
  }
  return (
    <div className={cx(s.wrap, inset && s.inset)}>
      <div className={cx(s.well, disabled && s.disabled)}>
        <textarea
          ref={ref}
          className={s.input}
          rows={1}
          value={value}
          placeholder={placeholder}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className={s.send}
          aria-label={sendLabel}
          title={`${sendLabel} (${SEND_SHORTCUT})`}
          disabled={!canSend}
          onClick={onSubmit}
        >
          <Icon name="arrowUp" size={16} strokeWidth={2.4} />
        </button>
      </div>
      {error ? <p id={errorId} className={s.error}>{error}</p> : null}
    </div>
  )
}
