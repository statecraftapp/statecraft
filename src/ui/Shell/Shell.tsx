import type { ReactNode } from 'react'
import { cx } from '../cx'
import s from './Shell.module.css'

// The admin shell's frame: the top bar and the sticky row under it. Specific
// to that one surface; its menus and controls use the generic components.

/** The sticky 52px bar across the top of every admin page. `end` sits at the right. */
export function TopBar({ narrow, end, children }: { narrow?: boolean; end?: ReactNode; children?: ReactNode }) {
  return (
    <header className={cx(s.topBar, narrow && s.topBarNarrow)}>
      {children}
      <div className={s.topBarEnd}>{end}</div>
    </header>
  )
}

/** The Statecraft mark at the far left of the top bar. */
export function ShellLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" role="img" aria-label="Statecraft" className={s.logo}>
      <path
        d="M8 4.7998C8 6.56712 9.43288 8 11.2002 8H16V16H8V11.2002C8 9.43288 6.56712 8 4.7998 8H0V0H8V4.7998Z"
        fill="currentColor"
      />
    </svg>
  )
}

/** The sticky row under the top bar that holds the section tabs. */
export function ShellNavBar({ children }: { children: ReactNode }) {
  return <div className={s.navBar}>{children}</div>
}

/** The account menu's round avatar: the photo, or an initial on the brand gradient. */
export function AccountAvatar({ imageUrl, initial }: { imageUrl?: string | null; initial: ReactNode }) {
  return (
    <span aria-hidden className={s.accountAvatar}>
      {imageUrl ? <img src={imageUrl} alt="" className={s.accountAvatarImage} /> : initial}
    </span>
  )
}

/** A workspace's initial in a square chip. `current` fills it with the accent. */
export function WorkspaceChip({ size = 'regular', current, children }: { size?: 'regular' | 'sm'; current?: boolean; children: ReactNode }) {
  return <span aria-hidden className={cx(s.chip, size === 'sm' && s.chipSm, current && s.chipCurrent)}>{children}</span>
}
