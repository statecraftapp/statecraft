import { formatDateTime } from '../../lib/relativeTime'

export interface FrameVersion {
  _id: string
  frameId: string
  name: string
  changedAt?: number
  changedBy: string | null
  source: 'app' | 'file' | 'agent'
  savedAt: number
  replacedBy: 'newer' | 'restore'
}

/** Who wrote a replaced change, where and when. */
export function versionText(v: FrameVersion, localMode: boolean): string {
  const who = !localMode && v.changedBy
  const where =
    v.source === 'file'
      ? who ? `Changed in its file on ${who}'s computer` : 'Changed in its file'
      : v.source === 'agent'
        ? who ? `Changed by an agent for ${who}` : 'Changed by an agent'
        : who ? `Changed in the app by ${who}` : 'Changed in the app'
  return v.changedAt
    ? `${where}, ${formatDateTime(v.changedAt)}`
    : `${where}. Replaced on ${formatDateTime(v.savedAt)}`
}

/** The notice after a file and the app both changed. Null if there is nothing new to say. */
export function conflictText(
  versions: FrameVersion[],
  seen: number,
): { title: string; note: string; newest: number } | null {
  const fresh = versions.filter((v) => v.replacedBy === 'newer' && v.savedAt > seen)
  if (fresh.length === 0) return null
  const newest = Math.max(...fresh.map((v) => v.savedAt))
  const frames = new Set(fresh.map((v) => v.frameId))
  return frames.size === 1
    ? {
        title: `"${fresh[0].name}" was changed in the app and in its file.`,
        note: 'Statecraft kept the newer change. You can restore the other one.',
        newest,
      }
    : {
        title: `${frames.size} frames were changed in the app and in their files.`,
        note: 'Statecraft kept the newer change to each frame. You can restore the others.',
        newest,
      }
}
