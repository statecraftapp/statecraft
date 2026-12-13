import { cx } from '../cx'
import { Icon } from '../Icon/Icon'
import s from './RunProgress.module.css'

export type ImportPhaseState = 'done' | 'current' | 'pending' | 'failed' | 'skipped'

/** One step of an agent run, as `RunProgress` and `RunCard` draw it. */
export interface ImportPhase {
  key: string
  label: string
  state: ImportPhaseState
  /** Small muted note under the label, e.g. "cancelling". */
  sublabel?: string
  /**
   * The step is waiting on the person, not the agent: publish, pick journeys.
   * `RunProgress` draws it as a static accent segment rather than the animated
   * one. Set from data, never inferred from the label.
   */
  awaitingUser?: boolean
}

type Segment = 'done' | 'ok' | 'fail' | 'now' | 'turn' | 'idle'

/**
 * How one phase draws. A finished run turns every segment green. The step in
 * hand animates only while the agent is working on it; a step waiting on the
 * person (or a stopped run) holds still.
 */
function segmentFor(phase: ImportPhase, allDone: boolean, isLive: boolean): Segment {
  // A skipped step did not happen, so it never draws as done.
  if (phase.state === 'skipped') return 'idle'
  if (allDone) return 'ok'
  switch (phase.state) {
    case 'done': return 'done'
    case 'failed': return 'fail'
    case 'current': return phase.awaitingUser || !isLive ? 'turn' : 'now'
    default: return 'idle'
  }
}

const spoken: Record<Segment, string> = {
  done: 'done', ok: 'done', fail: 'failed', now: 'in progress', turn: 'waiting for you', idle: 'not started',
}

/**
 * The run's phases as a row of 4px segments with a label under each. The
 * animated segment is the only "working" signal on a run page: there is no
 * spinner. Under reduced motion it stands still at 60%.
 */
export function RunProgress({ phases, isLive = false }: { phases: ImportPhase[]; isLive?: boolean }) {
  const allDone = phases.length > 0 && phases.every((p) => p.state === 'done' || p.state === 'skipped')
  return (
    <ol role="list" className={s.track} style={{ gridTemplateColumns: `repeat(${phases.length}, minmax(0, 1fr))` }}>
      {phases.map((phase) => {
        const seg = segmentFor(phase, allDone, isLive)
        return (
          <li key={phase.key} className={cx(s.step, s[seg])} aria-current={phase.state === 'current' ? 'step' : undefined}>
            <span aria-hidden className={s.bar} />
            <span className={s.label}>
              {seg === 'done' || seg === 'ok' ? <Icon name="check" size={12} strokeWidth={3} /> : null}
              {seg === 'fail' ? <Icon name="x" size={12} strokeWidth={3} /> : null}
              <span className={s.name}>{phase.label}</span>
              <span className={s.srOnly}>{`, ${phase.state === 'skipped' ? 'skipped' : spoken[seg]}`}</span>
            </span>
            {phase.sublabel ? <span className={s.sublabel}>{phase.sublabel}</span> : null}
          </li>
        )
      })}
    </ol>
  )
}
