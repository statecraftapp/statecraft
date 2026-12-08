import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '../Button/Button'
import { Row } from '../Stack/Stack'
import s from './CopyField.module.css'

/**
 * A read-only value (a link, a token) with a Copy button. Selecting the field
 * selects all of it. `actions` sit after the button.
 */
export function CopyField({
  value, label, size = 'regular', onCopied, actions,
}: {
  value: string
  /** Accessible name for the field. */
  label: string
  size?: 'regular' | 'sm'
  onCopied?: () => void
  actions?: ReactNode
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(t)
  }, [copied])
  return (
    <Row gap={2} align="stretch">
      <input
        type="text"
        readOnly
        value={value}
        aria-label={label}
        className={s.field}
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button
        size={size}
        // writeText must run synchronously in the handler: WebKit revokes clipboard permission across an await.
        onClick={() => {
          navigator.clipboard.writeText(value).then(() => {
            setCopied(true)
            onCopied?.()
          }).catch(() => {})
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
      {actions}
    </Row>
  )
}
