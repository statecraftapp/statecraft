// Desktop-only "On this Mac" shelf on the workspace Design Systems route
// (issue #221 Phase 2). Lists the `kind: live` design systems registered to
// this machine's daemon and lets the user rebuild, unregister or open them,
// plus register a new one by pointing at an existing `statecraft.yaml`.
//
// Only rendered when `isDesktop()` (the route gates it), so the native bridge
// calls are always safe here. It replaces the tray's DesignSystemsPanel +
// LiveSourceWizard. Creation is manifest-first, with no field-collection form,
// since `statecraft.yaml` is the single source of truth (#49).

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { DesignSystemAdapter } from '../../types/designSystem'
import type {
  CustomAdapterError,
  CustomAdapterPending,
} from '../../store/designSystemContextTypes'
import { isDesktop } from '../../lib/desktop'
import {
  listLiveDesignSystems,
  localMachineShelfTitle,
  onLiveSourcesChanged,
  pickManifestFile,
  readManifestSlug,
  registerLiveManifest,
  revealInFinder,
  triggerLiveBuild,
  unregisterLiveSource,
} from '../../lib/localMachine'
import { runtimeConfig } from '../../lib/runtimeConfig'
import type { LiveDsRow } from '../../lib/desktopTypes'
import { currentBuildFailure, type CurrentBuildFailure } from '../../../convex/lib/buildFailure'
import { useDesignSystem } from '../../store/DesignSystemContext'
import {
  RowActionsMenu,
  RowMenuDivider,
  RowMenuItem,
} from '../DesignSystemRowMenu'
import { DsPaletteChip } from '../DesignSystemListRow'
import { SetupCommandPanel } from './SetupCommandPanel'
import { setupCommandPanelKey } from './setupCommandButton'
import { initialSlug } from './manifestSlug'
import {
  Badge, Button, Card, Field, IconTile, Input, ListRow, Row, Stack, StatusDot, Text,
} from '../../ui'

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

const FOREIGN_PUBLISH_WARNING_MS = 5 * 60 * 1000

// --- slug rules (mirror daemon/core/src/live_source/init.rs validate_slug) --
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/

function validateSlug(slug: string): string | null {
  if (!slug) return 'Required.'
  if (slug.length < 3) return 'Too short — minimum 3 characters.'
  if (slug.length > 32) return 'Too long — maximum 32 characters.'
  if (!SLUG_RE.test(slug))
    return 'Lower-case letters, digits and dashes only; cannot start or end with a dash.'
  return null
}

// --- path helpers (macOS, `/` separators) ----------------------------------
const dirname = (p: string) =>
  p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/'

// --- time formatting -------------------------------------------------------
function formatRelative(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}
function formatElapsed(startMs: number): string {
  const s = Math.max(0, Math.round((Date.now() - startMs) / 1000))
  return s < 60 ? `${s}s` : `${Math.round(s / 60)}m`
}

// --- status (ported from DesignSystemsPanel.computeRowStatus) ---------------
type StatusVariant = 'live' | 'building' | 'failed' | 'foreign' | 'pending'

function computeRowStatus(row: LiveDsRow): {
  variant: StatusVariant
  label: string
  /** Set when this computer's latest build failed. */
  failure?: CurrentBuildFailure
} {
  if (
    row.foreignPublishObservedAt &&
    Date.now() - row.foreignPublishObservedAt < FOREIGN_PUBLISH_WARNING_MS
  ) {
    return {
      variant: 'foreign',
      label: 'Another machine is also publishing this slug',
    }
  }
  if (row.buildPhase) {
    const elapsed = formatElapsed(row.buildPhase.startedAtMs)
    return {
      variant: 'building',
      label: `Building (${row.buildPhase.phase}${elapsed ? ` · ${elapsed}` : ''})`,
    }
  }
  const failure = currentBuildFailure(row.lastBuild, row.publishedBundle?.publishedAt)
  if (failure) {
    return { variant: 'failed', label: failure.title, failure }
  }
  // Once this computer has built the design system, its own `lastBuild` says
  // whether that build failed. The shared status from a build
  // (`daemon-watcher`) may then be another computer's, so only other checks'
  // failures show here.
  const errors =
    row.lastBuild && row.status?.source === 'daemon-watcher' ? [] : (row.status?.errors ?? [])
  if (errors.length > 0) {
    const first = errors[0]
    return { variant: 'failed', label: first.hintTitle ?? first.message ?? 'Build failed' }
  }
  if (row.publishedBundle) {
    return {
      variant: 'live',
      label: `Live · published ${formatRelative(row.publishedBundle.publishedAt)}`,
    }
  }
  return { variant: 'pending', label: 'Waiting for first build…' }
}

const DOT_TONE: Record<StatusVariant, 'success' | 'warning' | 'error' | 'muted'> = {
  live: 'success',
  building: 'warning',
  failed: 'error',
  foreign: 'warning',
  pending: 'muted',
}
const LABEL_TONE: Record<StatusVariant, 'secondary' | 'error' | 'warning' | 'tertiary'> = {
  live: 'secondary',
  building: 'secondary',
  failed: 'error',
  foreign: 'warning',
  pending: 'tertiary',
}

// Why the palette can be missing, as four distinct outcomes rather than one
// blank chip. The build state (`StatusVariant`) answers "did the daemon
// produce a bundle?"; this answers the separate question "did the editor
// resolve an adapter, and did it carry colour tokens?". Collapsing the two
// renders "still resolving", "resolve failed" and "declares no colours"
// identically as a grey initial, so a healthy DS with a full `tokens.colors:`
// block looks exactly like a broken one.
type PaletteState =
  | { kind: 'colors'; colors: string[] }
  | { kind: 'resolving' }
  | { kind: 'unresolved'; message?: string }
  | { kind: 'noTokens' }

// Which adapter backs this shelf row, and what its palette says. The daemon
// row's `designSystemId` is its cached copy of the Convex `_id`, refreshed on
// every workspace pull, and is the key the editor's adapters are stored under.
function resolvePaletteState(
  row: LiveDsRow,
  ctx: {
    adapters: DesignSystemAdapter[]
    customErrors: CustomAdapterError[]
    customPending: CustomAdapterPending[]
    rowsLoaded: boolean
  },
): PaletteState {
  const match = <T extends { id: string }>(xs: T[]): T | undefined =>
    xs.find((x) => x.id === row.designSystemId)

  const adapter = match(ctx.adapters)
  if (adapter) {
    const colors = (adapter.tokens?.colors ?? [])
      .map((c) => c.value)
      .filter((v): v is string => Boolean(v))
    return colors.length > 0 ? { kind: 'colors', colors } : { kind: 'noTokens' }
  }

  const failed = match(ctx.customErrors)
  if (failed) return { kind: 'unresolved', message: failed.message }
  // Still in flight, or the workspace's rows haven't arrived yet. Either way
  // we don't know enough to call it a failure.
  if (match(ctx.customPending) || !ctx.rowsLoaded) return { kind: 'resolving' }
  return { kind: 'unresolved' }
}

// 44×44 chip anchoring each row, matching the main DS list: colour bands from
// the published DS's own palette when live (the list's own `DsPaletteChip`), a
// glyph tile while building or when the build failed, and a palette-state tile
// otherwise. Each tile carries a tooltip saying which of those it is.
function OnThisMacChip({
  variant,
  palette,
  name,
}: {
  variant: StatusVariant
  palette: PaletteState
  name: string
}) {
  const tile = (title: string, glyph: ReactNode) => (
    <Stack title={title} noShrink>
      <IconTile size={44} tone="muted">
        {glyph}
      </IconTile>
    </Stack>
  )
  if (variant === 'building') {
    return tile('Building — preview pending', <Text size="md" tone="tertiary">⟳</Text>)
  }
  if (variant === 'failed') {
    return tile('No preview — build failed', <Text size="md" tone="error">⚠</Text>)
  }
  // The bundle is built and published, so anything missing now is on the
  // editor's side of the line, and the row says so.
  if (palette.kind === 'resolving') {
    return tile("Loading this design system's palette…", <Text size="md" tone="tertiary">…</Text>)
  }
  if (palette.kind === 'unresolved') {
    return tile(
      palette.message
        ? `No preview — this design system did not load: ${palette.message}`
        : "No preview — this design system did not load in the editor. Its bundle published fine, so try reloading.",
      <Text size="md" tone="warning">?</Text>,
    )
  }
  if (palette.kind === 'noTokens') {
    // The list's initial tile, with a tooltip saying why there are no bands.
    return tile(
      `${name} — no colour tokens declared in its statecraft.yaml`,
      <Text size="md" weight="semibold">{(name || '?').charAt(0).toUpperCase()}</Text>,
    )
  }
  return <DsPaletteChip colors={palette.colors} name={name} />
}

export function OnThisMacDesignSystems({
  workspaceId,
  onSlugsChange,
}: {
  workspaceId: string
  /** Reports the slugs registered on this machine so the route can de-dup
   * them out of the cloud "Your design systems" list. */
  onSlugsChange?: (slugs: string[]) => void
}) {
  const { adapters, customErrors, customPending, rowsLoaded } = useDesignSystem()
  const navigate = useNavigate()
  const [rows, setRows] = useState<LiveDsRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busySlug, setBusySlug] = useState<string | null>(null)
  const onSlugsChangeRef = useRef(onSlugsChange)
  onSlugsChangeRef.current = onSlugsChange

  const refetch = useCallback(async () => {
    try {
      const all = await listLiveDesignSystems()
      const mine = all.filter(
        (r) => r.workspaceId === workspaceId && r.category === 'liveOnThisMachine',
      )
      setRows(mine)
      setError(null)
      onSlugsChangeRef.current?.(mine.map((r) => r.slug))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let cancelled = false
    void refetch()
    void onLiveSourcesChanged(() => {
      void refetch()
    }).then((u) => {
      if (cancelled) u()
      else unlisten = u
    })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [refetch])

  // --- register-existing-manifest form -------------------------------------
  const [register, setRegister] = useState<
    { manifestPath: string; repoRoot: string; slug: string } | null
  >(null)
  const [registering, setRegistering] = useState(false)
  const [registerError, setRegisterError] = useState<string | null>(null)

  const onConnect = async () => {
    setRegisterError(null)
    const manifestPath = await pickManifestFile()
    if (!manifestPath) return
    const repoRoot = dirname(manifestPath)
    const { slug, error } = await initialSlug(manifestPath, readManifestSlug)
    setRegister({ manifestPath, repoRoot, slug })
    setRegisterError(error)
  }

  const onSubmitRegister = async () => {
    if (!register) return
    const slugErr = validateSlug(register.slug)
    if (slugErr) {
      setRegisterError(slugErr)
      return
    }
    setRegistering(true)
    setRegisterError(null)
    try {
      await registerLiveManifest({
        repoRoot: register.repoRoot,
        workspaceId,
        slug: register.slug,
        manifestPath: register.manifestPath,
      })
      setRegister(null)
      await refetch()
    } catch (e) {
      setRegisterError(e instanceof Error ? e.message : String(e))
    } finally {
      setRegistering(false)
    }
  }

  const onRebuild = async (row: LiveDsRow) => {
    setBusySlug(row.slug)
    try {
      await triggerLiveBuild(row.workspaceId, row.slug)
      await refetch()
    } catch (e) {
      window.alert(`Rebuild failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusySlug(null)
    }
  }

  const desktop = isDesktop()
  const localMode = runtimeConfig().localMode
  const shelfTitle = localMachineShelfTitle()

  const onUnregister = async (row: LiveDsRow) => {
    const place = desktop ? 'this Mac' : 'this computer'
    const keepCopy = localMode
      ? 'The last published bundle stays in the workspace — this only stops watching and rebuilding from the local repository.'
      : 'The design system stays on the server for collaborators — this only stops rebuilding from the local repository.'
    if (
      !window.confirm(
        `Unregister “${row.displayName}” on ${place}?\n\n${keepCopy}`,
      )
    )
      return
    setBusySlug(row.slug)
    try {
      await unregisterLiveSource(row.workspaceId, row.slug)
      await refetch()
    } catch (e) {
      window.alert(`Unregister failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusySlug(null)
    }
  }

  return (
    <Stack as="section" gap={3} paddingY={8}>
      <Row justify="between" align="baseline" gap={4}>
        <Stack gap={1}>
          <Row gap={2}>
            <Text as="h2" size="md" weight="medium">
              {shelfTitle}
            </Text>
            <Badge tone="accent">{desktop ? 'Desktop app' : 'Local'}</Badge>
          </Row>
          <Text as="p" size="xs" tone="secondary" maxWidth={560}>
            Design systems built live from a repository on {desktop ? 'this Mac' : 'this computer'}.
            Edit source files and save — the canvas rebuilds automatically from{' '}
            <code>statecraft.yaml</code>.
          </Text>
        </Stack>
        <Stack noShrink>
          <Button size="sm" onClick={onConnect}>
            Connect a local design system…
          </Button>
        </Stack>
      </Row>

      {register ? (
        <Card tone="quiet" paddingY={4} paddingX={4.5}>
          <Stack gap={3}>
            <Text as="div" size="xs" tone="secondary">
              Registering{' '}
              <Text as="code" mono tone="primary">{register.manifestPath}</Text>
              <br />
              Repo root:{' '}
              <Text as="code" mono tone="primary">{register.repoRoot}</Text>
            </Text>
            <Stack maxWidth={320}>
              <Field
                label="Slug"
                id="ds-slug"
                hint={
                  register.slug ? undefined : (
                    <>
                      Enter a slug, such as acme-ui, or add <code>slug:</code> to statecraft.yaml
                    </>
                  )
                }
                error={registerError ?? undefined}
              >
                <Input
                  // The visible label is linked through `id`. The name is also
                  // set on the input, so tools that read only the input's own
                  // attributes find it.
                  name="slug"
                  aria-label="Slug"
                  value={register.slug}
                  autoFocus
                  required
                  onChange={(e) => setRegister({ ...register, slug: e.target.value })}
                  placeholder="acme-ui"
                />
              </Field>
            </Stack>
            <Row gap={2}>
              <Button
                variant="primary"
                disabled={registering || validateSlug(register.slug) !== null}
                onClick={onSubmitRegister}
              >
                {registering ? 'Registering…' : 'Register'}
              </Button>
              <Button
                disabled={registering}
                onClick={() => {
                  setRegister(null)
                  setRegisterError(null)
                }}
              >
                Cancel
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {error ? (
        <Text as="p" size="sm" tone="error">{error}</Text>
      ) : null}

      {!loading && rows.length === 0 && !register ? (
        <Card tone="dashed" paddingY={4} paddingX={4.5}>
          <Text as="div" size="sm" tone="secondary" align="center">
            No local design systems yet. Connect one by pointing at a repo's{' '}
            <code>statecraft.yaml</code>.
          </Text>
        </Card>
      ) : null}

      <Stack>
        {rows.map((row) => {
          const palette = resolvePaletteState(row, {
            adapters,
            customErrors,
            customPending,
            rowsLoaded,
          })
          return (
            <OnThisMacRow
              key={row.slug}
              row={row}
              palette={palette}
              busy={busySlug === row.slug}
              onOpen={
                row.designSystemId
                  ? () =>
                      void navigate({
                        to: '/w/$workspaceId/design-systems/$dsId',
                        params: { workspaceId, dsId: row.designSystemId },
                      })
                  : undefined
              }
              onRebuild={() => void onRebuild(row)}
              onUnregister={() => void onUnregister(row)}
              onRefresh={() => void refetch()}
            />
          )
        })}
      </Stack>
    </Stack>
  )
}

// One "On this Mac" row. Mirrors the cloud `CustomRowItem` interaction model:
// clicking the row opens the DS preview (detail page), and the local
// live-source actions (Rebuild / Open repo / Reveal _status.md / Unregister)
// live behind the shared ⋮ menu. The status dot, line and failure hint stay in
// the row body, since they are live build state rather than actions.
function OnThisMacRow({
  row,
  palette,
  busy,
  onOpen,
  onRebuild,
  onUnregister,
  onRefresh,
}: {
  row: LiveDsRow
  palette: PaletteState
  busy: boolean
  onOpen?: () => void
  onRebuild: () => void
  onUnregister: () => void
  onRefresh: () => void
}) {
  const status = computeRowStatus(row)
  const rebuildDisabled =
    busy || !row.repoRootExists || status.variant === 'building'
  const fwPrefix = row.framework
    ? `${capitalize(String(row.framework))} · `
    : ''
  // A built-and-published DS whose adapter never loaded is its own failure,
  // distinct from a failed build: the daemon did its job and the editor did
  // not. Say so on the line rather than leaving a bare `?` chip to carry it.
  const paletteFailed =
    palette.kind === 'unresolved' &&
    status.variant !== 'failed' &&
    status.variant !== 'building'
  const statusLine =
    status.variant === 'failed'
      ? status.label
      : paletteFailed
        ? `${fwPrefix}${status.label} · did not load in the editor`
        : `${fwPrefix}${status.label}${
            status.variant === 'building'
              ? ' · preview appears when it publishes'
              : ''
          }`

  return (
    <ListRow onClick={onOpen}>
      <OnThisMacChip
        variant={status.variant}
        palette={palette}
        name={row.displayName}
      />
      <Stack grow gap={1.5}>
        <Row gap={2}>
          <StatusDot tone={DOT_TONE[status.variant]} />
          <Text size="md" weight="medium">
            {row.displayName}
          </Text>
        </Row>

        <Stack gap={1}>
          <Text
            as="div"
            size="xs"
            mono={status.variant === 'failed'}
            tone={
              status.variant === 'failed'
                ? 'error'
                : paletteFailed
                  ? 'warning'
                  : LABEL_TONE[status.variant]
            }
          >
            {statusLine}
          </Text>

          {status.failure?.detail ? (
            <Text as="div" size="xs" mono preWrap breakAll tone="secondary">
              {status.failure.detail}
            </Text>
          ) : null}

          {status.failure?.suggestion ? (
            <Text as="div" size="xs" tone="secondary">
              {status.failure.suggestion}
            </Text>
          ) : null}

          {status.variant === 'failed' && !status.failure && row.status?.errors?.[0]?.hintSuggestion ? (
            <Text as="div" size="xs" tone="secondary">
              {row.status.errors[0].hintSuggestion}
            </Text>
          ) : null}

          {status.variant === 'failed' && row.status?.errors?.[0]?.command ? (
            <SetupCommandPanel
              key={setupCommandPanelKey(row.status.errors[0].command)}
              command={row.status.errors[0].command}
              target={{ workspaceId: row.workspaceId, slug: row.slug }}
              onFinished={onRefresh}
            />
          ) : null}
        </Stack>
      </Stack>

      <RowActionsMenu>
        {(close) => (
          <>
            <RowMenuItem
              label={busy ? 'Rebuilding…' : 'Rebuild'}
              disabled={rebuildDisabled}
              title={
                !row.repoRootExists
                  ? 'Repo folder is missing on disk'
                  : status.variant === 'building'
                    ? 'A build is already running'
                    : 'Nudge a rebuild'
              }
              onClick={() => {
                close()
                onRebuild()
              }}
            />
            {row.repoRoot ? (
              <RowMenuItem
                label={
                  row.repoRootExists
                    ? isDesktop()
                      ? 'Open repo in Finder'
                      : 'Open repo folder'
                    : 'Repo moved — locate'
                }
                onClick={() => {
                  close()
                  void revealInFinder(row.repoRoot as string)
                }}
              />
            ) : null}
            <RowMenuItem
              label="Reveal _status.md"
              onClick={() => {
                close()
                void revealInFinder(row.statusMdPath)
              }}
            />
            <RowMenuDivider />
            <RowMenuItem
              label="Unregister…"
              danger
              disabled={busy}
              onClick={() => {
                close()
                onUnregister()
              }}
            />
          </>
        )}
      </RowActionsMenu>
    </ListRow>
  )
}
