// The status line of a row in the "On this Mac" shelf. Kept apart from the
// component so it can be tested without rendering.

import type { LiveDsRow, SetupCommand } from '../../lib/desktopTypes'
import { currentBuildFailure, type CurrentBuildFailure } from '../../../backend/lib/buildFailure'

export const FOREIGN_PUBLISH_WARNING_MS = 5 * 60 * 1000

export type StatusVariant = 'live' | 'building' | 'failed' | 'foreign' | 'pending'

export type RowStatus = {
  variant: StatusVariant
  label: string
  /** Set when this computer's latest build failed. */
  failure?: CurrentBuildFailure
  /** The suggestion under a failure that is not this computer's build, such
   * as a health check's. */
  suggestion?: string
  /** A command this computer can run before building again. */
  command?: SetupCommand
}

export function formatRelative(ms: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

function formatElapsed(startMs: number, now: number): string {
  const s = Math.max(0, Math.round((now - startMs) / 1000))
  return s < 60 ? `${s}s` : `${Math.round(s / 60)}m`
}

/**
 * The row's status. A build result comes only from this computer's own
 * record (`row.lastBuild`), never from the shared status a build wrote
 * (`daemon-watcher`), which may be another member's computer. A publish from
 * elsewhere does not hide this computer's failure: the record is replaced as
 * soon as this computer builds again.
 */
export function computeRowStatus(row: LiveDsRow, now: number = Date.now()): RowStatus {
  if (
    row.foreignPublishObservedAt &&
    now - row.foreignPublishObservedAt < FOREIGN_PUBLISH_WARNING_MS
  ) {
    return {
      variant: 'foreign',
      label: 'Another machine is also publishing this slug',
    }
  }
  if (row.buildPhase) {
    const elapsed = formatElapsed(row.buildPhase.startedAtMs, now)
    return {
      variant: 'building',
      label: `Building (${row.buildPhase.phase}${elapsed ? ` · ${elapsed}` : ''})`,
    }
  }
  const failure = currentBuildFailure(row.lastBuild)
  if (failure) {
    return {
      variant: 'failed',
      label: failure.title,
      failure,
      command: row.lastBuild?.error?.command ?? undefined,
    }
  }
  // Other checks (the editor's resolver, the health check) describe the
  // published version, which is the same for everyone.
  const errors = row.status?.source === 'daemon-watcher' ? [] : (row.status?.errors ?? [])
  if (errors.length > 0) {
    const first = errors[0]
    return {
      variant: 'failed',
      label: first.hintTitle ?? first.message ?? 'Build failed',
      suggestion: first.hintSuggestion ?? undefined,
    }
  }
  if (row.publishedBundle) {
    return {
      variant: 'live',
      label: `Live · published ${formatRelative(row.publishedBundle.publishedAt, now)}`,
    }
  }
  return { variant: 'pending', label: 'Waiting for first build…' }
}
