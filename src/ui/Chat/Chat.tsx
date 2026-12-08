import type { ReactNode } from 'react'
import { cx } from '../cx'
import { Pulse } from '../Spinner/Spinner'
import s from './Chat.module.css'

/** One turn in a chat transcript: the bubble, a status line inside it, and a row under it. */
export function ChatMessage({
  from, status, footer, children,
}: {
  /** `user` sits right on the deeper fill; `assistant` sits left. */
  from: 'user' | 'assistant'
  /** Shown at the foot of the bubble (a `ChatStatus`). */
  status?: ReactNode
  /** Full-width row under the bubble (a saved-version row). */
  footer?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className={cx(s.message, from === 'user' && s.fromUser)}>
      <div className={s.bubble}>
        {children}
        {status ? <div className={s.status}>{status}</div> : null}
      </div>
      {footer ? <div className={s.footer}>{footer}</div> : null}
    </div>
  )
}

/** A dot and a muted label: the agent is working, or its reply was cut off. */
export function ChatStatus({
  state, title, children,
}: {
  /** `working` pulses an accent dot; `interrupted` is a hollow dot in italics. */
  state: 'working' | 'interrupted'
  title?: string
  children: ReactNode
}) {
  return (
    <div className={cx(s.chatStatus, state === 'interrupted' && s.interrupted)} title={title}>
      {state === 'working' ? <Pulse size={7} tone="accent" /> : <span aria-hidden className={s.hollowDot} />}
      {children}
    </div>
  )
}

/** The model's visible reasoning inside a reply. */
export function ChatThought({ children }: { children: ReactNode }) {
  return <div className={s.thought}>{children}</div>
}

/** A run error inside a reply. */
export function ChatError({ children }: { children: ReactNode }) {
  return <div className={s.error}>⚠ {children}</div>
}

/** One tool call inside a reply: name, a status glyph and a one-line summary. */
export function ChatToolCall({
  name, status, summary,
}: { name: string; status: 'running' | 'ok' | 'error'; summary?: ReactNode }) {
  const icon = status === 'running' ? '…' : status === 'ok' ? '✓' : '✕'
  return (
    <div className={cx(s.tool, status === 'ok' && s.toolOk, status === 'error' && s.toolError)}>
      <code className={s.toolName}>{name}</code>
      <span>{icon}</span>
      {summary ? <span className={s.toolSummary}>{summary}</span> : null}
    </div>
  )
}

/** A ruled strip in a chat window: the header, a notice line, the composer. */
export function ChatBar({
  edge = 'top', density = 'regular', highlight, title, children,
}: {
  /** Which side carries the rule. */
  edge?: 'top' | 'bottom'
  /** `compact` for a single line of small text. */
  density?: 'regular' | 'compact'
  /** Recessed fill, for a notice that needs action. */
  highlight?: boolean
  title?: string
  children: ReactNode
}) {
  return (
    <div
      title={title}
      className={cx(s.bar, edge === 'bottom' && s.bottom, density === 'compact' && s.compact, highlight && s.highlight)}
    >
      {children}
    </div>
  )
}
