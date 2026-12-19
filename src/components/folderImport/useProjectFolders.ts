import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery } from '../../../server/runtime/react'
import { api } from '../../../convex/_generated/api'
import type { ProjectFolder } from '../../lib/desktopTypes'
import { canManageLocalMachine, listProjectFolders } from '../../lib/localMachine'
import { offeredFolders } from './offeredFolders'

/** The project folders on this computer. `offered` is undefined until known. */
export function useProjectFolders(): {
  all: ProjectFolder[] | undefined
  offered: ProjectFolder[] | undefined
  failed: boolean
  refresh: () => void
} {
  const [all, setAll] = useState<ProjectFolder[]>()
  const [failed, setFailed] = useState(false)
  const refresh = useCallback(() => {
    if (!canManageLocalMachine()) return
    listProjectFolders().then(
      (folders) => {
        setAll(folders)
        setFailed(false)
      },
      (err) => {
        console.error('[app error] project folders', err)
        setFailed(true)
      },
    )
  }, [])
  useEffect(refresh, [refresh])
  const projectIds = useMemo(
    () => (all ?? []).flatMap((f) => f.linkedProjectId ?? []).sort(),
    [all],
  )
  const server = useQuery(api.sync.folderProjects, all ? { projectIds } : 'skip')
  const offered = useMemo(
    () => (all && server ? offeredFolders(all, server) : undefined),
    [all, server],
  )
  return { all, offered, failed, refresh }
}
