/** Seconds as `m:ss` (`3:32`, `12:05`). */
export function formatClock(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds))
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}
