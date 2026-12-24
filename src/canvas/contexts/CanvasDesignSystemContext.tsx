/**
 * Canvas-side `useDesignSystem()` provider.
 *
 * Wires the command-port `set-design-system` flow from the editor into
 * the shared `resolveCustomAdapter`. The editor pushes:
 *   - YAML (data source of truth)
 *   - Pre-fetched bundle URLs (so the canvas, which has no Backend auth,
 *     can still load kind:live / kind:local bundles)
 *
 * The canvas calls `resolveCustomAdapter` locally with a stubbed
 * `BundleUrlFetcher` that returns the pre-fetched URLs. This sidesteps
 * the auth boundary while reusing every line of resolver logic.
 *
 * The hook holds adapters in a tiny map keyed by Backend id; the active
 * adapter is whichever one the latest `set-design-system` referenced.
 */

import React, { createContext, useContext, useEffect, useMemo, useState } from 'react'
import type {
  AdapterStatus,
  CustomAdapterError,
  CustomAdapterPending,
} from '../../store/designSystemContextTypes'
import type { DesignSystemAdapter, ThemeMode } from '../../types/designSystem'
import { parseDesignSystemYaml } from '../../adapters/yamlSchema'
import {
  resolveCustomAdapter,
  type BundleUrlFetcher,
} from '../../adapters/resolver'
import { subscribeCanvasPortsCanvasSide } from '../../bridge/canvasBridge'
import { onPortMessage, type CommandPortMessage, type SetDesignSystemCommand } from '../../bridge/protocol'

const PLACEHOLDER_ADAPTER: DesignSystemAdapter = {
  id: '__canvas-pending__',
  name: 'Loading…',
  scope: {},
  components: [],
  reactIframeLoad: { scopeNames: [] },
}

// The status held until the editor's first `set-design-system` lands. Its
// `name` is rendered verbatim to the user by `AdapterStatusCard` ("Loading
// <name>…") on every coded frame, so it has to read as a design system
// rather than as an internal bridge term. It used to say 'awaiting bridge',
// which is what a stranded canvas showed users.
const PRE_BRIDGE_STATUS: AdapterStatus = { kind: 'pending', name: 'design system' }

// Dev-only: how long a canvas document may sit wired-to-ports but never told
// which design system to render before we shout about it. Replaces the
// diagnostic value the leaked 'awaiting bridge' string used to carry.
const STALL_WARN_MS = 5000

interface CanvasDesignSystemContextValue {
  adapters: DesignSystemAdapter[]
  activeAdapter: DesignSystemAdapter
  activeAdapterStatus: AdapterStatus
  selectedAdapterId: string | null
  setActiveAdapterId: (id: string) => void
  iframeFrames: boolean
  setIframeFrames: (on: boolean) => void
  customErrors: CustomAdapterError[]
  customPending: CustomAdapterPending[]
  _setCustomState: (state: {
    adapters: DesignSystemAdapter[]
    errors: CustomAdapterError[]
    pending: CustomAdapterPending[]
  }) => void
  rowsLoaded: boolean
  _setRowsLoaded: (loaded: boolean) => void
  themeMode: ThemeMode
  setThemeMode: (mode: ThemeMode) => void
  // Workspace-wide Group / Flex Group / Text component defaults (tagNames or
  // null), pushed from the editor. A project's own override (yjs meta) wins.
  groupDefaults: {
    groupComponent: string | null
    flexGroupComponent: string | null
    textComponent: string | null
  }
}

const CanvasDesignSystemCtx = createContext<CanvasDesignSystemContextValue | null>(null)

export const CanvasDesignSystemProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [themeMode, setThemeMode] = useState<ThemeMode>('light')
  const [groupDefaults, setGroupDefaults] = useState<{
    groupComponent: string | null
    flexGroupComponent: string | null
    textComponent: string | null
  }>({ groupComponent: null, flexGroupComponent: null, textComponent: null })
  const [activeAdapter, setActiveAdapter] = useState<DesignSystemAdapter>(PLACEHOLDER_ADAPTER)
  const [activeAdapterStatus, setActiveAdapterStatus] = useState<AdapterStatus>(PRE_BRIDGE_STATUS)
  const [selectedAdapterId, setSelectedAdapterId] = useState<string | null>(null)

  useEffect(() => {
    // Track the spec we most recently received so we ignore stale
    // resolutions if the editor pushes a new spec while one is in flight.
    let activeRequest = 0
    // Whether the editor has ever told this canvas document which DS to use.
    // Only used to arm the dev stall warning below.
    let received = false
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    // The design system frames are showing. A new build of it, such as after
    // a publish, keeps it on screen until the new build resolves, so frames
    // are not unmounted for the pending card.
    let readyId: string | null = null

    const handleSetDesignSystem = async (spec: SetDesignSystemCommand['spec']) => {
      received = true
      if (stallTimer) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
      const requestToken = ++activeRequest

      if (!spec) {
        readyId = null
        setActiveAdapter(PLACEHOLDER_ADAPTER)
        setActiveAdapterStatus({ kind: 'none' })
        setSelectedAdapterId(null)
        return
      }

      setSelectedAdapterId(spec.id)
      if (spec.id !== readyId) {
        readyId = null
        setActiveAdapterStatus({ kind: 'pending', name: spec.name })
      }

      const parsed = parseDesignSystemYaml(spec.yaml)
      if (!parsed.ok) {
        if (requestToken !== activeRequest) return
        readyId = null
        setActiveAdapter(PLACEHOLDER_ADAPTER)
        setActiveAdapterStatus({
          kind: 'error',
          name: spec.name,
          message: parsed.errors
            .map((e) => (e.path ? `${e.path}: ${e.message}` : e.message))
            .join('; '),
        })
        return
      }

      // Convert pre-fetched URLs to the resolver's BundleUrlFetcher
      // shape. The canvas cannot reach Backend, so this is a const-return
      // shim that hands back what the editor already signed.
      const fetchBundleUrls: BundleUrlFetcher = async () => ({
        js: spec.bundleUrls?.jsUrl ?? null,
        css: spec.bundleUrls?.cssUrl ?? null,
        peers: spec.bundleUrls?.peers,
        devServers: spec.bundleUrls?.devServers ?? [],
      })

      // Bundle progress reporting used to bridge the parent-realm bundle
      // download into the editor's loading overlay. The parent no longer
      // downloads the bundle (the iframe imports it directly in its own
      // realm), so the progress callback has no source and was removed.

      try {
        const adapter = await resolveCustomAdapter(
          parsed.data,
          spec.id,
          spec.name,
          spec.builtinKey,
          fetchBundleUrls,
          spec.framework,
        )
        if (requestToken !== activeRequest) return
        const stamped: DesignSystemAdapter = {
          ...adapter,
          framework: adapter.framework ?? spec.framework,
          createdAt: adapter.createdAt ?? spec.createdAt,
        }
        readyId = spec.id
        setActiveAdapter(stamped)
        setActiveAdapterStatus({ kind: 'ready', adapter: stamped })
      } catch (err) {
        if (requestToken !== activeRequest) return
        readyId = null
        setActiveAdapter(PLACEHOLDER_ADAPTER)
        setActiveAdapterStatus({
          kind: 'error',
          name: spec.name,
          message: (err as Error).message,
        })
      }
    }

    let stopCommand: (() => void) | null = null
    const unsub = subscribeCanvasPortsCanvasSide((ports) => {
      stopCommand?.()
      stopCommand = null
      if (!ports) return
      // We're wired to a command port, so the editor knows we exist. If no
      // `set-design-system` follows, the push was dropped and this document is
      // stranded: every coded frame sits on the pending card forever, because
      // the DS spec has no pull path to recover with.
      if (import.meta.env.DEV && !received && stallTimer === null) {
        stallTimer = setTimeout(() => {
          if (received) return
          console.warn(
            '[canvas-ds] wired to the command port but never received `set-design-system` — ' +
              'frames will stay on the pending card. See useParentDesignSystemBridge.',
          )
        }, STALL_WARN_MS)
      }
      stopCommand = onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
        if (msg.kind === 'set-design-system') {
          void handleSetDesignSystem(msg.spec)
        } else if (msg.kind === 'set-theme-mode') {
          setThemeMode(msg.mode)
        } else if (msg.kind === 'set-group-defaults') {
          setGroupDefaults({
            groupComponent: msg.groupComponent,
            flexGroupComponent: msg.flexGroupComponent,
            textComponent: msg.textComponent,
          })
        }
      })
    })

    return () => {
      if (stallTimer) clearTimeout(stallTimer)
      stopCommand?.()
      unsub()
    }
  }, [])

  const value = useMemo<CanvasDesignSystemContextValue>(
    () => ({
      adapters: activeAdapter === PLACEHOLDER_ADAPTER ? [] : [activeAdapter],
      activeAdapter,
      activeAdapterStatus,
      selectedAdapterId,
      setActiveAdapterId: () => {
        console.warn('[canvas-ds] setActiveAdapterId() — only the editor controls active id')
      },
      iframeFrames: true,
      setIframeFrames: () => {},
      customErrors: [],
      customPending: [],
      _setCustomState: () => {},
      rowsLoaded: activeAdapterStatus.kind !== 'pending',
      _setRowsLoaded: () => {},
      themeMode,
      setThemeMode,
      groupDefaults,
    }),
    [activeAdapter, activeAdapterStatus, selectedAdapterId, themeMode, groupDefaults],
  )

  return (
    <CanvasDesignSystemCtx.Provider value={value}>{children}</CanvasDesignSystemCtx.Provider>
  )
}

export function useDesignSystem(): CanvasDesignSystemContextValue {
  const ctx = useContext(CanvasDesignSystemCtx)
  if (!ctx) throw new Error('useDesignSystem must be used within CanvasDesignSystemProvider')
  return ctx
}

/**
 * Minimal `useDesignSystem()` provider for standalone single-frame preview
 * surfaces (`canvas.html?surface=play|tile|capture`), which receive their
 * `DesignSystemAdapter` and `themeMode` directly over a dedicated MessagePort
 * rather than subscribing to the 5-port editor↔canvas workspace bridge.
 */
export const StaticCanvasDesignSystemProvider: React.FC<{
  themeMode: ThemeMode
  children: React.ReactNode
}> = ({ themeMode, children }) => {
  const value = useMemo<CanvasDesignSystemContextValue>(
    () => ({
      adapters: [],
      activeAdapter: PLACEHOLDER_ADAPTER,
      activeAdapterStatus: { kind: 'none' },
      selectedAdapterId: null,
      setActiveAdapterId: () => {},
      iframeFrames: true,
      setIframeFrames: () => {},
      customErrors: [],
      customPending: [],
      _setCustomState: () => {},
      rowsLoaded: true,
      _setRowsLoaded: () => {},
      themeMode,
      setThemeMode: () => {},
      groupDefaults: {
        groupComponent: null,
        flexGroupComponent: null,
        textComponent: null,
      },
    }),
    [themeMode],
  )
  return (
    <CanvasDesignSystemCtx.Provider value={value}>{children}</CanvasDesignSystemCtx.Provider>
  )
}
