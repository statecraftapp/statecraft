import type { ReactNode } from 'react'
import { cx } from '../cx'
import { Heading } from '../Text/Text'
import { space, type Space } from '../tokens'
import s from './Page.module.css'

/** The admin-area page column. */
export function Page({ width = 'regular', children }: { width?: 'regular' | 'narrow' | 'wide'; children: ReactNode }) {
  return <div className={cx(s.page, width !== 'regular' && s[width])}>{children}</div>
}

/** Page title, one-line description and trailing actions. */
export function PageHeader({
  title, description, actions, spaceBelow = 8, align = 'end',
}: {
  title: ReactNode
  /** Where the actions sit against the title block: level with its bottom (default) or its top. */
  align?: 'end' | 'start'
  description?: ReactNode
  actions?: ReactNode
  /** Space between the header and the page body, on the spacing scale. */
  spaceBelow?: Space
}) {
  return (
    <header className={s.header} style={{ marginBottom: space(spaceBelow), alignItems: align === 'start' ? 'flex-start' : undefined }}>
      <div className={s.headerText}>
        <Heading level={1}>{title}</Heading>
        {description ? <p className={s.description}>{description}</p> : null}
      </div>
      {actions ? <div className={s.actions}>{actions}</div> : null}
    </header>
  )
}

/**
 * The identity block at the top of a run page: what the run is, the source
 * facts it ran against (the subtitle, conventionally <strong>-labelled), and a
 * trailing control. Ruled underneath.
 *
 * @deprecated Use `RunCard`, which carries the title, facts, phases and status
 * in one card. Kept for the Trace run page only, which is pending deletion.
 */
export function RunHeader({
  title, actions, breakAll, children,
}: {
  title: ReactNode
  actions?: ReactNode
  /** Let a long URL in the subtitle break anywhere (trace runs). */
  breakAll?: boolean
  children?: ReactNode
}) {
  return (
    <div className={s.runHeader}>
      <div className={s.runHeaderTop}>
        <h1 className={s.runTitle}>{title}</h1>
        {actions ? <div className={s.actions}>{actions}</div> : null}
      </div>
      {children ? <p className={cx(s.runSubtitle, breakAll && s.breakAll)}>{children}</p> : null}
    </div>
  )
}

/** A calm header over a full-width section: title left, mono meta right, rule under. */
export function SectionHeader({ title, meta }: { title: ReactNode; meta?: ReactNode }) {
  return (
    <div className={s.sectionHeader}>
      <h2 className={s.sectionTitle}>{title}</h2>
      {meta ? <span className={s.sectionMeta}>{meta}</span> : null}
    </div>
  )
}

/** A settings section: title and help on a left rail, controls on the right. Sections after the first are ruled. */
export function SettingsSection({
  title, help, danger, children,
}: { title: ReactNode; help?: ReactNode; danger?: boolean; children: ReactNode }) {
  return (
    <section className={s.rail}>
      <div>
        <h2 className={cx(s.railTitle, danger && s.railDanger)}>{title}</h2>
        {help ? <p className={s.railHelp}>{help}</p> : null}
      </div>
      <div className={s.railBody}>{children}</div>
    </section>
  )
}

/** A hairline rule. With `label`, the label sits centred between two rules. */
export function Divider({ orientation = 'horizontal', label }: { orientation?: 'horizontal' | 'vertical'; label?: ReactNode }) {
  if (label) {
    return (
      <div role="separator" className={s.labelled}>
        <span className={s.labelledLine} />
        <span className={s.labelledText}>{label}</span>
        <span className={s.labelledLine} />
      </div>
    )
  }
  return orientation === 'vertical'
    ? <span role="separator" aria-orientation="vertical" className={cx(s.divider, s.dividerVertical)} />
    : <hr className={s.divider} />
}
