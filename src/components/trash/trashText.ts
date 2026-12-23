import { formatDate } from '../../lib/relativeTime'

export interface TrashedProject {
  _id: string
  name: string
  trashedAt: number
  trashedFrom: 'app' | 'folder' | 'cli' | 'agent'
  trashedBy: string | null
}

export interface RestoreResult {
  restored: number
  gone: number
  /** Names of component edits that stay in Trash. */
  blocked: string[]
  frames?: number
  framesGone?: number
  /** Projects still in Trash that had a frame restored. */
  stillInTrash?: string[]
}

export const projectCount = (n: number) => `${n} ${n === 1 ? 'project' : 'projects'}`

const frameCount = (n: number) => `${n} ${n === 1 ? 'frame' : 'frames'}`

/** What a restore or an Undo did. */
export function restoreText(result: RestoreResult): { text: string; ok: boolean } {
  const { restored, gone, blocked, frames = 0, framesGone = 0, stillInTrash = [] } = result
  if (frames + framesGone > 0) {
    const parts: string[] = []
    if (frames > 0) parts.push(`${frameCount(frames)} restored.`)
    if (framesGone > 0) {
      parts.push(`${frameCount(framesGone)} ${framesGone === 1 ? 'was' : 'were'} deleted for good.`)
    }
    if (stillInTrash.length > 0) {
      const names = stillInTrash.map((name) => `"${name}"`).join(', ')
      parts.push(
        stillInTrash.length === 1
          ? `${frames === 1 ? 'Its' : 'Their'} project, ${names}, is still in Trash.`
          : `These projects are still in Trash: ${names}.`,
      )
    }
    const projects = restored + gone + blocked.length > 0 ? restoreText({ restored, gone, blocked }) : null
    if (projects) parts.unshift(projects.text)
    return {
      text: parts.join(' '),
      ok: framesGone === 0 && stillInTrash.length === 0 && (projects?.ok ?? true),
    }
  }
  const total = restored + gone + blocked.length
  if (total === 0) return { text: 'There is nothing to restore.', ok: false }
  if (gone === total) {
    return { text: `${gone === 1 ? 'This project was' : 'These projects were'} deleted for good.`, ok: false }
  }
  if (restored === total) return { text: `${projectCount(restored)} restored.`, ok: true }
  const parts = restored > 0 || total > 1 ? [`${restored} of ${projectCount(total)} restored.`] : []
  if (gone > 0) parts.push(`${gone} ${gone === 1 ? 'was' : 'were'} deleted for good.`)
  if (blocked.length === 1) {
    parts.push(
      `"${blocked[0]}" already has a pending edit. Revert or hand off that edit, then restore this one.`,
    )
  } else if (blocked.length > 1) {
    const names = blocked.map((name) => `"${name}"`).join(', ')
    parts.push(
      `These components already have pending edits: ${names}. Revert or hand off those edits, then restore these.`,
    )
  }
  return { text: parts.join(' '), ok: false }
}

/** Who deleted the project, from where and when. */
export function deletedText(p: TrashedProject, localMode: boolean): string {
  const date = formatDate(p.trashedAt)
  const who = localMode ? null : p.trashedBy
  if (p.trashedFrom === 'folder') {
    return who
      ? `Its folder was deleted on ${who}'s computer on ${date}.`
      : `Its folder was deleted on ${date}.`
  }
  return who ? `${who} deleted "${p.name}" on ${date}.` : `"${p.name}" was deleted on ${date}.`
}

/** What deleting a workspace removes. */
export function workspaceDeleteText(live: number, trashed: number): string {
  const parts = ['this workspace']
  if (live > 0) parts.push(`its ${projectCount(live)}`)
  if (trashed > 0) parts.push(`${projectCount(trashed)} in Trash`)
  const last = parts.pop()
  const all = parts.length > 0 ? `${parts.join(', ')} and ${last}` : last
  return `Deletes ${all}. Folders on synced computers stay there. You cannot undo this.`
}

/** The frames a person just deleted that are still in Trash. Null if there are none. */
export function deletedFramesText(frames: { name: string }[]): string | null {
  if (frames.length === 0) return null
  return frames.length === 1 ? `"${frames[0].name}" is in Trash.` : `${frames.length} frames are in Trash.`
}

/** What a restored frame brings back, and the transitions that wait for another frame. */
export function frameRestoredText(
  frame: { name: string; joins: string[] },
  inTrash: { id: string; name: string }[],
): string {
  const text = `"${frame.name}" has been restored.`
  const names = inTrash.filter((f) => frame.joins.includes(f.id)).map((f) => `"${f.name}"`)
  if (names.length === 0) return text
  const last = names.pop()
  const others = names.length > 0 ? `${names.join(', ')} and ${last}` : last
  const count = `${frame.joins.length} ${frame.joins.length === 1 ? 'transition' : 'transitions'}`
  return `${text} ${count} will return when you restore ${others}.`
}
