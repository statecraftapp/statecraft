import type { ReactNode } from 'react'
import s from './Band.module.css'

export function Band({ children }: { children: ReactNode }) {
  return <div className={s.band}>{children}</div>
}
