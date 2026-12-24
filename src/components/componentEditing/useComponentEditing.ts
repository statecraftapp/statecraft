// Entry point for component editing (issue #164), including the folder-served
// design systems of issue #244.
//
// The whole Edit-vs-Open decision is server-side (`componentImports.create`
// returns `alreadyEditing` and the existing project), because a double-click
// races two creates past any client-side check. This hook is the thin client
// half: it calls create, and — for a folder-imported design system — makes sure
// the user's own daemon is serving the folder BEFORE the worker goes looking
// for it.
//
// ## Why folder systems need a pre-flight the GitHub ones don't
//
// A GitHub run clones; the worker needs nothing from this machine. A folder run
// reads the design system's source over the #223 relay from the very machine
// the user is sitting at, so three things must be true before the run is
// dispatched: the desktop app is running, this machine has a durable binding
// for the design system (`folder-sources.json`), and the daemon has dialled the
// relay. None of that is knowable server-side, which is why
// `assertComponentInlineable` deliberately doesn't try.
//
// Order matters: serve first, then create. The daemon is then already parked at
// the relay when the worker dials in, rather than the worker arriving first and
// failing to pair.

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
  /** Not a folder-served design system — nothing to arrange. */
  | { kind: 'not-applicable' }
  /** Folder-served, on a team server with no local stack or desktop app. */
  | { kind: 'needs-desktop' }
  /** Folder-served and this machine doesn't know where the folder is. */
  | { kind: 'needs-folder'; label?: string }
  /** Folder-served and ready to go. */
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

  /**
   * Resolve this machine's binding for a folder-served design system, offering
   * a folder picker when there isn't one. Returns false if the user backed out.
   */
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
   * Start (or open) an edit for one component.
   *
   * Returns the destination it navigated to, or null when nothing happened —
   * the user cancelled a folder pick, or no local folder bridge is available.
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

        // A coding agent reads the folder this machine has connected for the
        // design system, when there is one. The design system keeps its
        // stored repository for pull requests.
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

        // Someone is already editing this component — open their project rather
        // than minting a second one. Costs nothing, which is why the cost
        // confirmation never appears on this path.
        if (result.alreadyEditing && result.projectId) {
          await navigate({
            to: '/w/$workspaceId/p/$projectId',
            params: { workspaceId, projectId: result.projectId },
          })
          return 'opened'
        }

        if (!result.runId) return null
        if (agentRoute.codingAgentName) await agentRoute.startAgent(result.runId, 'component_import')

        // Fired here rather than on every press: the `alreadyEditing` branch
        // above spends nothing and mints nothing, so counting it would make the
        // event mean "someone clicked Edit" instead of "an inline run started".

        // Folder-served: get the local process dialling the relay before the
        // worker arrives. Best-effort — if it fails the run lands on
        // `folder_connect_failed`, which the run page explains and offers a
        // retry for, and that is a better place to recover than a modal here.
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

/**
 * Whether a folder-served design system can be edited from this machine right
 * now. Drives the Components list's **Locate folder…** state, so the user is
 * told what's missing instead of being handed a run that could only fail to
 * connect.
 */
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
