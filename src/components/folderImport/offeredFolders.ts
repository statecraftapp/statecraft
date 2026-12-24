import type { ProjectFolder } from '../../lib/desktopTypes'

/** The folders to offer for import: those with no project on this server. A
 * folder linked to another server is that server's. After a project is deleted
 * for good, its folder is offered only if sync left it in place. */
export function offeredFolders(
  folders: ProjectFolder[],
  server: { serverId: string | null; existing: string[]; deleted: string[] },
): ProjectFolder[] {
  const existing = new Set(server.existing)
  return folders.filter((f) => {
    if (f.linkedServerId && f.linkedServerId !== server.serverId) return false
    if (!f.linkedProjectId || f.isCopy) return true
    if (f.inUse && server.deleted.includes(f.linkedProjectId)) return false
    return !existing.has(f.linkedProjectId)
  })
}

/** "`a.jsx`, `b.jsx` and 3 more". */
export function nameSome(names: string[], most = 5): string {
  if (names.length <= most) return names.join(', ')
  return `${names.slice(0, most).join(', ')} and ${names.length - most} more`
}

export function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`
}
