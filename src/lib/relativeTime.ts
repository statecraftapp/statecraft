/**
 * "just now" / "6m ago" / "3d ago" / a date once it's older than a week.
 *
 * There are already several inline copies of this shape in the tree
 * (`AppShell.tsx`, `Home.tsx`, `ActivityRow.tsx`, `AgentsPanel.tsx`,
 * `CommentThread.tsx`, `OnThisMacDesignSystems.tsx`). This is the shared one to
 * import from rather than mint a seventh; the existing copies can migrate here
 * whenever they're next touched.
 */
export function formatRelativeTime(ts: number, now: number = Date.now()): string {
  const s = Math.floor((now - ts) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** A date in GOV.UK style, in the reader's time zone: "15 December 2026". */
export function formatDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/**
 * A date and time in GOV.UK style, in the reader's time zone:
 * "15 December 2026 at 10:51am", with "midnight" and "midday" for 12am and
 * 12pm.
 */
export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const date = formatDate(ts);
  if (d.getMinutes() === 0 && d.getHours() % 12 === 0) {
    return `${date} at ${d.getHours() === 0 ? 'midnight' : 'midday'}`;
  }
  const hour = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  const minute = String(d.getMinutes()).padStart(2, '0');
  const period = d.getHours() < 12 ? 'am' : 'pm';
  return `${date} at ${hour}:${minute}${period}`;
}
