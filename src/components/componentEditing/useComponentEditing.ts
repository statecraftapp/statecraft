// Entry point for component editing, including folder-served design systems.
//
// Edit-vs-open deduplication happens server-side (`componentImports.create`
// returns `alreadyEditing` and the existing project) to avoid double-click
// races. For folder-served design systems, this hook ensures the desktop app
// has a folder binding and starts serving the folder to the relay before the
// worker connects.

import { useCallback, useEffect, useState } from 'react'
import { useMutation } from '../../../server/runtime/react'
import { useNavigate } from '@tanstack/react-router'
import { api } from '../../../backend/_generated/api'
import type { Id } from '../../../backend/_generated/dataModel'
import {
  bindDesignSystemFolder,
  canImportFolder,
  pickImportFolder,
  resolveDesignSystemFolder,
  serveFolderForDesignSystem,
} from '../../lib/folderImport'
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady'
import { useCodingAgentRoute } from '../runs/useCodingAgentRoute'
import type { RepoSourceKind } from '../../types'

export type FolderReadiness =
  | { kind: 'not-applicable' }
  | { kind: 'needs-desktop' }
  | { kind: 'needs-folder'; label?: string }
  | { kind: 'ready'; label: string }

export function useComponentEditing(args: {
  workspaceId: Id<'workspaces'>
  designSystemId: Id<'designSystems'>
  repoSourceKind: RepoSourceKind | undefined
}) {
  const { workspaceId, designSystemId, repoSourceKind } = args
  const createRun = useMutation(api.componentImports.create)
  const openFromCatalog = useMutation(api.componentEdits.openFromCatalog)
  const { ready: keyReady } = useAnthropicKeyReady()
  const agentRoute = useCodingAgentRoute()
  const navigate = useNavigate()
  const [busyComponent, setBusyComponent] = useState<string | null>(null)

  const isFolder = repoSourceKind === 'folder'
  const usesCatalogEdit = (!keyReady && agentRoute.route !== 'codingAgent') || !repoSourceKind

  /** Resolve the local folder binding for a folder-served design system, prompting if unset. */
  const ensureFolderBound = useCallback(async (): Promise<boolean> => {
    if (!isFolder) return true
    if (!canImportFolder()) return false
    const existing = await resolveDesignSystemFolder(designSystemId)
    if (existing) return true
    const picked = await pickImportFolder()
    if (!picked) return false
    const outcome = await bindDesignSystemFolder({
      workspaceId,
      designSystemId,
      path: picked,
    })
    return outcome === 'bound'
  }, [designSystemId, isFolder, workspaceId])

  /**
   * Start or open an edit for one component. Returns null if the user cancels
   * folder selection or no local folder bridge is available.
   */
  const startEditing = useCallback(
    async (componentName: string): Promise<'opened' | 'started' | null> => {
      setBusyComponent(componentName)
      try {
        if (usesCatalogEdit) {
          const opened = await openFromCatalog({
            workspaceId,
            designSystemId,
            componentName,
          })
          await navigate({
            to: '/w/$workspaceId/p/$projectId',
            params: { workspaceId, projectId: opened.projectId },
          })
          return 'opened'
        }

        if (isFolder && !(await ensureFolderBound())) return null

        // Coding agents read a locally connected folder when available, while
        // the design system keeps its stored repository for pull requests.
        const connected =
          agentRoute.codingAgentName && !isFolder && canImportFolder()
            ? await resolveDesignSystemFolder(designSystemId).catch(() => null)
            : null

        const result = await createRun({
          workspaceId,
          designSystemId,
          componentName,
          codingAgent: agentRoute.codingAgentName,
          connectedFolderLabel: connected?.label,
        })

        // Reuse the existing edit project when someone is already editing this component.
        if (result.alreadyEditing && result.projectId) {
          await navigate({
            to: '/w/$workspaceId/p/$projectId',
            params: { workspaceId, projectId: result.projectId },
          })
          return 'opened'
        }

        if (!result.runId) return null
        if (agentRoute.codingAgentName) await agentRoute.startAgent(result.runId, 'component_import')

        // Best-effort: start serving the folder to the relay before the worker
        // connects. Failures surface on the run page (`folder_connect_failed`)
        // with a retry action.
        if ((isFolder || result.readsFolder) && canImportFolder()) {
          try {
            const outcome = await serveFolderForDesignSystem({
              designSystemId,
              runId: result.runId,
              runKind: 'componentImport',
            })
            if (outcome === 'needs-repick') {
              const picked = await pickImportFolder()
              if (picked) {
                await bindDesignSystemFolder({ workspaceId, designSystemId, path: picked })
                await serveFolderForDesignSystem({
                  designSystemId,
                  runId: result.runId,
                  runKind: 'componentImport',
                })
              }
            }
          } catch {
            // Fall through to the run page; it reports the connection failure.
          }
        }

        await navigate({
          to: '/w/$workspaceId/component-import/$runId',
          params: { workspaceId, runId: result.runId },
        })
        return 'started'
      } finally {
        setBusyComponent(null)
      }
    },
    [
      createRun,
      agentRoute,
      designSystemId,
      ensureFolderBound,
      isFolder,
      navigate,
      openFromCatalog,
      usesCatalogEdit,
      workspaceId,
    ],
  )

  return { startEditing, busyComponent, isFolder, usesCatalogEdit }
}

/** Checks whether a folder-served design system has a local folder binding ready. */
export function useFolderReadiness(args: {
  designSystemId: Id<'designSystems'>
  repoSourceKind: RepoSourceKind | undefined
}): FolderReadiness | null {
  const { designSystemId, repoSourceKind } = args
  const [state, setState] = useState<FolderReadiness | null>(null)

  useEffect(() => {
    if (repoSourceKind !== 'folder') {
      setState({ kind: 'not-applicable' })
      return
    }
    if (!canImportFolder()) {
      setState({ kind: 'needs-desktop' })
      return
    }
    let cancelled = false
    void resolveDesignSystemFolder(designSystemId)
      .then((binding) => {
        if (cancelled) return
        setState(binding ? { kind: 'ready', label: binding.label } : { kind: 'needs-folder' })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'needs-folder' })
      })
    return () => {
      cancelled = true
    }
  }, [designSystemId, repoSourceKind])

  return state
}
