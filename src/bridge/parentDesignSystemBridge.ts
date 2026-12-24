/**
 * Parent-side hook that pushes the active design system over the
 * command port to the canvas iframe.
 *
 * The editor's DesignSystemContext fetches DS YAML + auth-signed bundle
 * URLs from Backend; the canvas can't do either. This hook bridges the
 * gap: whenever `activeAdapter` changes (or its row updates), the
 * matching DS row is found, bundle URLs are pre-fetched if needed, and
 * the spec is posted to the canvas. The canvas calls the shared
 * `resolveCustomAdapter` locally to materialise the live React
 * components.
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

// Sentinel key for the `spec: null` ("no design system") push, so the cleared
// branch dedupes through the same port-scoped record as a real spec. Real keys
// are `${rowId}|${updatedAt}`, so this can never collide with one.
const NULL_KEY = '__no-design-system__'

export function useParentDesignSystemBridge({ ports, workspaceId, activeAdapterId }: Options) {
  const backend = useBackend()
  // Slim: this subscription re-fires on every unrelated row change in the
  // workspace, and only one row's yaml is ever posted. That body is fetched by
  // id below, inside the same dedupe-guarded async block as the bundle URLs.
  const rows = useQuery(
    api.designSystems.listSlimForWorkspace,
    workspaceId ? { workspaceId } : 'skip',
  )
  // Workspace-wide Group / Flex Group component defaults. Pushed to the canvas
  // independently of the DS spec so a defaults edit propagates even when the DS
  // itself is unchanged.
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
  // What we last successfully posted, and on which command port.
  //
  // Port-scoped because a canvas iframe reload — a project switch, the
  // CanvasIframe connect watchdog's `_r` nonce, or canvas-side HMR — mints a new
  // canvas document whose `CanvasDesignSystemProvider` starts back at its empty
  // placeholder. The editor's `ports` object is fresh each handshake, so keying
  // on the row alone made the effect re-run and then skip, leaving every frame
  // stuck on "Loading design system…". The DS spec is the only bridge payload
  // with no pull path, unlike the doc port's `sync-request` and the handshake's
  // READY heartbeat, so a missed push is permanent.
  //
  // The `(rowId, updatedAt)` half of the key still matters within a document.
  // `getBundleUrls` re-signs on every call, because Backend `storage.getUrl()`
  // rotates URLs, so a key including the URL string would invalidate on every
  // `rows` poll: re-sending to canvas, re-running the resolver and re-fetching
  // the entire bundle. `updatedAt` changes only on a real row mutation.
  const lastSentRef = useRef<{ port: MessagePort; key: string } | null>(null)

  useEffect(() => {
    if (!ports) return
    // Capture once: the async closure below must post on, and record, the port
    // it started with rather than a newer one from a later handshake.
    const port = ports.commandPort
    const alreadySent = (key: string) =>
      lastSentRef.current?.port === port && lastSentRef.current.key === key

    // No active adapter — tell the canvas to clear its DS.
    if (!activeAdapterId || !rows) {
      if (alreadySent(NULL_KEY)) return
      const cleared: SetDesignSystemCommand = { kind: 'set-design-system', spec: null }
      postOnPort<CommandPortMessage>(port, cleared)
      lastSentRef.current = { port, key: NULL_KEY }
      return
    }

    // `activeAdapterId` arrives as whichever identifier the project or user
    // selected. That is usually the row's Backend `_id`, but for built-in
    // templates (seeded fixtures) it is the stable builtin key
    // (`'shadcn'`, `'radix-ui'`, …), because the resolver canonicalises
    // builtin adapters under that slug. Match on both.
    const row = rows.find((r) => r._id === activeAdapterId || r.builtinKey === activeAdapterId)
    if (!row) {
      // The active id doesn't match any known row (race during workspace
      // switch). Skip and wait for either side to settle.
      return
    }

    // Dedupe before the bundle-URL query — see `lastSentRef` above for why
    // the key is `(rowId, updatedAt)` rather than the signed URLs.
    const key = `${row._id}|${row.updatedAt ?? 0}|${row.devServerStartedAtMs ?? 0}|${row.personalDevServerStartedAtMs ?? 0}`
    if (alreadySent(key)) {
      return
    }

    let cancelled = false

    void (async () => {
      // The YAML body no longer rides along on the row (it lives in
      // `designSystemBodies`), so fetch this one row's. Unlike the bundle URLs
      // below, a failure here is not swallowed: posting a spec with an empty
      // yaml would resolve to a design system with no components, which reads
      // as "renders nothing" rather than as an error. Bailing without recording
      // `lastSentRef` leaves the canvas on a visible "Loading design system…"
      // and lets the next `rows` update retry.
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

      // Pre-fetch bundle URLs unconditionally. The query returns nulls for
      // non-bundle design systems, which is what we want to forward. Backend's
      // shape is `{ js, css }`; the bridge re-keys to `{ jsUrl, cssUrl }` to
      // match the resolver's `BundleUrlFetcher`.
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
      // Record the send only once it has actually happened. Marking the key
      // before the `await` stranded the canvas whenever a dep changed
      // mid-flight: this run bailed on `cancelled` without posting, and the
      // re-run saw its own key in the ref and skipped. Nothing was ever sent.
      // A cancelled run now leaves no trace, so the re-run posts.
      lastSentRef.current = { port, key }
    })()

    return () => {
      cancelled = true
    }
  }, [ports, rows, activeAdapterId, backend])
}
