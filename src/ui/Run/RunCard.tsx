import type { ReactNode } from 'react'
import { cx } from '../cx'
import { Icon, type IconName } from '../Icon/Icon'
import { Elapsed } from './Elapsed'
import type { ImportPhase } from './RunProgress'
import { RunProgress } from './RunProgress'
import s from './RunCard.module.css'

/** One fact under the run title: the repo, the branch, the design system. */
export type RunFact = { label: ReactNode; mono?: boolean; icon?: IconName }

export type RunStatusTone = 'live' | 'turn' | 'success' | 'error' | 'neutral'

export type RunCardProps = {
  /** The tile before the title: an `IconTile` at 52px. */
  mark?: ReactNode
  title: ReactNode
  facts?: RunFact[]
  /** A sentence under the facts: what a targeted journey covers. */
  summary?: ReactNode
  /** A small Cancel button, top right. Pass it only while the run can be cancelled. */
  cancel?: ReactNode
  /** Omit for a run with no steps (Figma, Trace): the card is then title and status. */
  phases?: ImportPhase[]
  isLive?: boolean
  /**
   * The line in the footer band. `lead` is bold ("Building."), `text` follows
   * it ("Attempt 2 of 5 · installing dependencies with pnpm."). The tone picks
   * the icon, which shows only when the run is not live.
   */
  status: { tone: RunStatusTone; lead: ReactNode; text?: ReactNode }
  /** Buttons at the end of the footer band: Publish, Open design system. */
  actions?: ReactNode
  /** Run start, for the `m:ss` clock shown while live. */
  elapsedSinceMs?: number
}

const statusIcon: Partial<Record<RunStatusTone, { name: IconName; className: string }>> = {
  success: { name: 'circleCheck', className: s.iconSuccess },
  turn: { name: 'circleCheck', className: s.iconTurn },
  error: { name: 'circleX', className: s.iconError },
}

/**
 * The head of every agent run page: what is being imported, how far it has
 * got, and the one thing to do next.
 */
export function RunCard({
  mark, title, facts, summary, cancel, phases, isLive = false, status, actions, elapsedSinceMs,
}: RunCardProps) {
  const icon = isLive ? undefined : statusIcon[status.tone]
  const showClock = isLive && elapsedSinceMs !== undefined
  return (
    <section className={s.card} aria-label={typeof title === 'string' ? title : undefined}>
      <div className={s.top}>
        {mark}
        <div className={s.identity}>
          <h1 className={s.title}>{title}</h1>
          {facts && facts.length > 0 ? (
            <div className={s.facts}>
              {facts.map((f, i) => (
                <span key={i} className={s.fact}>
                  {i > 0 ? <span aria-hidden className={s.sep}>·</span> : null}
                  {f.icon ? <Icon name={f.icon} size={13} /> : null}
                  <span className={cx(f.mono && s.mono)}>{f.label}</span>
                </span>
              ))}
            </div>
          ) : null}
          {summary ? <p className={s.summary}>{summary}</p> : null}
        </div>
        {cancel ? <div className={s.cancel}>{cancel}</div> : null}
      </div>
      {phases && phases.length > 0 ? (
        <div className={s.progress}>
          <RunProgress phases={phases} isLive={isLive} />
        </div>
      ) : null}
      <div className={cx(s.foot, !(phases && phases.length > 0) && s.flush)}>
        <div className={s.status} role="status">
          {icon ? (
            <span className={cx(s.statusIcon, icon.className)}>
              <Icon name={icon.name} size={17} />
            </span>
          ) : null}
          <span>
            <strong className={s.lead}>{status.lead}</strong>
            {status.text ? <> {status.text}</> : null}
          </span>
        </div>
        {showClock || actions ? (
          <div className={s.end}>
            {showClock ? (
              <span className={s.clock} aria-label="Elapsed time">
                <Elapsed sinceMs={elapsedSinceMs} />
              </span>
            ) : null}
            {actions}
          </div>
        ) : null}
      </div>
    </section>
  )
}
