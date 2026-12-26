/**
 * Pushes the active design system over the command port to the canvas iframe.
 *
 * The canvas cannot query backend YAML or signed bundle URLs directly, so this
 * hook fetches them on the parent side and posts the spec for the canvas to
 * resolve locally via `resolveCustomAdapter`.
 */

import type { DevServerInfo } from '../types/designSystem'
import { useEffect, useRef } from 'react'
import { useBackend, useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import type { CanvasBridgePorts } from './parentBridge'
import { postOnPort, type CommandPortMessage, type SetDesignSystemCommand, type SetGroupDefaultsCommand } from './protocol'

interface Options {
  ports: CanvasBridgePorts | null
  workspaceId: Id<'workspaces'> | null
  activeAdapterId: string | null
}

// Sentinel key for `spec: null` so clearing dedupes via `lastSentRef` without
// colliding with `${rowId}|${updatedAt}` keys.
const NULL_KEY = '__no-design-system__'

export function useParentDesignSystemBridge({ ports, workspaceId, activeAdapterId }: Options) {
  const backend = useBackend()
  // Slim query avoids fetching YAML for every design system in the workspace;
  // only the active row's body is fetched below.
  const rows = useQuery(
    api.designSystems.listSlimForWorkspace,
    workspaceId ? { workspaceId } : 'skip',
  )
  // Pushed independently of the DS spec so group-default edits propagate even
  // when the design system is unchanged.
  const groupDefaults = useQuery(
    api.workspaces.getGroupDefaults,
    workspaceId ? { workspaceId } : 'skip',
  )
  useEffect(() => {
    if (!ports || !groupDefaults) return
    const msg: SetGroupDefaultsCommand = {
      kind: 'set-group-defaults',
      groupComponent: groupDefaults.groupComponent,
      flexGroupComponent: groupDefaults.flexGroupComponent,
      textComponent: groupDefaults.textComponent,
    }
    postOnPort<CommandPortMessage>(ports.commandPort, msg)
  }, [ports, groupDefaults])
  // Last spec posted, scoped to the command port.
  //
  // Port-scoped because a canvas reload (project switch, watchdog `_r` nonce,
  // or HMR) creates a fresh `CanvasDesignSystemProvider` and new `ports`;
  // keying on the row alone would skip re-sending and leave frames stuck
  // loading (the DS spec has no pull path).
  //
  // Keyed by `(rowId, updatedAt, ...)` rather than bundle URLs because
  // `storage.getUrl()` rotates signed URLs on every query.
  const lastSentRef = useRef<{ port: MessagePort; key: string } | null>(null)

  useEffect(() => {
    if (!ports) return
    // Capture the port so the async closure posts to and records the port it started with.
    const port = ports.commandPort
    const alreadySent = (key: string) =>
      lastSentRef.current?.port === port && lastSentRef.current.key === key

    if (!activeAdapterId || !rows) {
      if (alreadySent(NULL_KEY)) return
      const cleared: SetDesignSystemCommand = { kind: 'set-design-system', spec: null }
      postOnPort<CommandPortMessage>(port, cleared)
      lastSentRef.current = { port, key: NULL_KEY }
      return
    }

    // Match by `_id` or `builtinKey` (built-in templates are canonicalised by slug).
    const row = rows.find((r) => r._id === activeAdapterId || r.builtinKey === activeAdapterId)
    if (!row) {
      // Active id does not match any row yet (e.g. mid workspace switch).
      return
    }

    const key = `${row._id}|${row.updatedAt ?? 0}|${row.devServerStartedAtMs ?? 0}|${row.personalDevServerStartedAtMs ?? 0}`
    if (alreadySent(key)) {
      return
    }

    let cancelled = false

    void (async () => {
      // Fetch YAML body separately (stored in `designSystemBodies`). Do not
      // swallow failures or record `lastSentRef`: posting empty YAML would
      // resolve an empty catalog, whereas bailing lets the next `rows` update retry.
      let yaml: string
      try {
        const bodies = await backend.query(api.designSystems.getBodiesByIds, {
          ids: [row._id],
        })
        const body = bodies.find((b) => b._id === row._id)
        if (!body) throw new Error(`no body row for ${row._id}`)
        yaml = body.yaml
      } catch (err) {
        console.error('[ds-bridge] design system yaml fetch failed', err)
        return
      }
      if (cancelled) return

      // Pre-fetch bundle URLs (returns nulls for non-bundle systems) and
      // re-key `{ js, css }` to `{ jsUrl, cssUrl }` for `BundleUrlFetcher`.
      let bundleUrls: {
        jsUrl: string
        cssUrl: string | null
        peers?: Record<string, string>
        devServers?: DevServerInfo[]
      } | null = null
      try {
        const fetched = await backend.query(api.designSystems.getBundleUrls, {
          designSystemId: row._id,
        })
        if (fetched && fetched.js) {
          bundleUrls = {
            jsUrl: fetched.js,
            cssUrl: fetched.css ?? null,
            peers: fetched.peers,
            devServers: fetched.devServers ?? [],
          }
        }
      } catch (err) {
        console.warn('[ds-bridge] bundle url fetch failed', err)
      }
      if (cancelled) return

      const msg: SetDesignSystemCommand = {
        kind: 'set-design-system',
        spec: {
          id: row._id,
          name: row.name,
          builtinKey: row.builtinKey,
          framework: row.framework ?? 'react',
          yaml,
          createdAt: row._creationTime,
          bundleUrls,
        },
      }
      postOnPort<CommandPortMessage>(port, msg)
      // Record only after posting; recording before `await` would skip the
      // retry if an earlier run was cancelled mid-flight.
      lastSentRef.current = { port, key }
    })()

    return () => {
      cancelled = true
    }
  }, [ports, rows, activeAdapterId, backend])
}
