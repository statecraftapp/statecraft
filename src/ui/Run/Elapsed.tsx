import { useEffect, useState } from 'react'
import { formatClock } from './clock'

/** Time since `sinceMs` as `m:ss`, ticking once a second. The run card's format. */
export function Elapsed({ sinceMs }: { sinceMs: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  const sec = Math.max(0, Math.floor((now - sinceMs) / 1000))
  return <span>{formatClock(sec)}</span>
}
