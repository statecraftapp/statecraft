import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery } from '../../../server/runtime/react'
import { api } from '../../../backend/_generated/api'
import { DesktopAppOutdatedError } from '../../lib/desktopBridge'
import type { ProjectFolder } from '../../lib/desktopTypes'
import { canManageLocalMachine, listProjectFolders } from '../../lib/localMachine'
import { offeredFolders } from './offeredFolders'

/**
 * The project folders on this computer. `offered` is undefined until known.
 * `outdatedApp` is true when the Mac app is too old to list them.
 */
export function useProjectFolders(): {
  all: ProjectFolder[] | undefined
  offered: ProjectFolder[] | undefined
  failed: boolean
  outdatedApp: boolean
  refresh: () => void
} {
  const [all, setAll] = useState<ProjectFolder[]>()
  const [failed, setFailed] = useState(false)
  const [outdatedApp, setOutdatedApp] = useState(false)
  const refresh = useCallback(() => {
    if (!canManageLocalMachine()) return
    listProjectFolders().then(
      (folders) => {
        setAll(folders)
        setFailed(false)
        setOutdatedApp(false)
      },
      (err) => {
        console.error('[app error] project folders', err)
        setFailed(true)
        setOutdatedApp(err instanceof DesktopAppOutdatedError)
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
  return { all, offered, failed, outdatedApp, refresh }
}
