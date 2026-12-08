import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '../Button/Button'
import { cx } from '../cx'
import { Icon, type IconName } from '../Icon/Icon'
import { IconTile } from '../IconTile/IconTile'
import { Pulse } from '../Spinner/Spinner'
import { formatClock } from './clock'
import s from './ActivityLog.module.css'

/** One line of an agent's activity. `at` is epoch ms. */
export type ActivityEntry =
  | { kind: 'phase'; id: string; at: number; label: string; detail?: string }
  | { kind: 'message'; id: string; at: number; text: string; from?: 'agent' | 'person' | 'system' }
  | { kind: 'tool'; id: string; at: number; summary: string; icon?: IconName; detail?: string }

export type ActivityLogProps = {
  entries: ActivityEntry[]
  /** Run start (epoch ms). Each entry's time is shown relative to it, as `m:ss`. */
  startedAt: number
  isLive: boolean
  /** Controlled collapse. Leave unset and the log collapses itself when the run finishes. */
  collapsed?: boolean
  onToggle?: (collapsed: boolean) => void
  /** Uncontrolled starting state once finished. Pass `false` for a failed run, so the reason is on screen. */
  defaultCollapsed?: boolean
  /** A `Composer` under the stream, while the agent can be told something. */
  composer?: ReactNode
  emptyText?: string
  maxHeight?: number
}

function durationWords(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(sec / 60)
  return m > 0 ? `${m} min ${sec % 60} s` : `${sec} s`
}

/**
 * The agent's activity as one continuous stream: phases, what it said and what
 * it did, each with its time since the run started. Pinned to the newest line
 * while live. A finished run folds to one row.
 */
export function ActivityLog({
  entries, startedAt, isLive, collapsed, onToggle, defaultCollapsed, composer,
  emptyText = 'Waiting for the agent to start.', maxHeight = 380,
}: ActivityLogProps) {
  const [ownCollapsed, setOwnCollapsed] = useState(() => !isLive && (defaultCollapsed ?? true))
  const wasLive = useRef(isLive)
  useEffect(() => {
    // A run that finishes while you watch folds away, unless told otherwise.
    if (wasLive.current && !isLive) setOwnCollapsed(defaultCollapsed ?? true)
    if (isLive) setOwnCollapsed(false)
    wasLive.current = isLive
  }, [isLive, defaultCollapsed])
  const isCollapsed = collapsed ?? ownCollapsed
  const toggle = (next: boolean) => {
    if (collapsed === undefined) setOwnCollapsed(next)
    onToggle?.(next)
  }

  const scrollRef = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useEffect(() => {
    const el = scrollRef.current
    if (el && isLive && pinned.current) el.scrollTop = el.scrollHeight
  }, [entries.length, isLive, isCollapsed])

  const steps = `${entries.length} ${entries.length === 1 ? 'step' : 'steps'}`
  const lastAt = entries.length > 0 ? entries[entries.length - 1].at : startedAt

  if (isCollapsed && !isLive) {
    return (
      <section className={s.card} aria-label="Agent activity">
        <div className={s.summary}>
          <IconTile size={36} tone="well"><Icon name="route" size={17} /></IconTile>
          <div className={s.summaryText}>
            <h2 className={s.summaryTitle}>Agent activity</h2>
            <div className={s.summaryMeta}>{`${steps} over ${durationWords(lastAt - startedAt)}`}</div>
          </div>
          <Button size="sm" aria-expanded={false} onClick={() => toggle(false)}>Show</Button>
        </div>
      </section>
    )
  }

  return (
    <section className={s.card} aria-label="Agent activity">
      <div className={s.header}>
        <h2 className={s.title}>Agent activity</h2>
        {isLive ? (
          <span className={s.live}><Pulse size={7} tone="accent" />Live</span>
        ) : (
          <span className={s.headerEnd}>
            <span className={s.meta}>{steps}</span>
            <Button size="sm" aria-expanded onClick={() => toggle(true)}>Hide</Button>
          </span>
        )}
      </div>
      <div
        ref={scrollRef}
        className={s.log}
        style={{ maxHeight }}
        role="log"
        aria-live={isLive ? 'polite' : 'off'}
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {entries.length === 0 && !isLive ? <p className={s.empty}>{emptyText}</p> : null}
        {entries.map((entry) => (
          <Row key={entry.id} entry={entry} time={formatClock((entry.at - startedAt) / 1000)} />
        ))}
        {isLive ? (
          <div className={s.entry}>
            <span className={s.time} />
            <span className={s.working}><Pulse size={7} tone="accent" />{entries.length === 0 ? emptyText : 'Working…'}</span>
          </div>
        ) : null}
      </div>
      {composer ? <div className={s.composer}>{composer}</div> : null}
    </section>
  )
}

function Row({ entry, time }: { entry: ActivityEntry; time: string }) {
  const [open, setOpen] = useState(false)
  let body: ReactNode
  if (entry.kind === 'phase') {
    body = (
      <span className={s.phase}>
        <Icon name="play" size={11} strokeWidth={2.6} />
        {entry.label}
        {entry.detail ? <span className={s.phaseDetail}>{entry.detail}</span> : null}
      </span>
    )
  } else if (entry.kind === 'message') {
    body = <span className={cx(s.message, entry.from && entry.from !== 'agent' && s.aside)}>{entry.text}</span>
  } else {
    const inner = (
      <>
        <Icon name={entry.icon ?? 'fileCode'} size={14} />
        <span>{entry.summary}</span>
      </>
    )
    body = entry.detail ? (
      <span className={s.toolWrap}>
        <button type="button" className={cx(s.tool, s.toolButton)} aria-expanded={open} onClick={() => setOpen(!open)}>
          {inner}
        </button>
        {open ? <pre className={s.detail}>{entry.detail.length > 4000 ? `${entry.detail.slice(0, 4000)}\n…` : entry.detail}</pre> : null}
      </span>
    ) : (
      <span className={s.tool}>{inner}</span>
    )
  }
  return (
    <div className={s.entry}>
      <span className={s.time}>{time}</span>
      {body}
    </div>
  )
}
