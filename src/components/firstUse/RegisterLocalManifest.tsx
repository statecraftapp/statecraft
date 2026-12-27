import { useCallback, useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { Id } from '../../../backend/_generated/dataModel'
import type { LiveDsRow } from '../../lib/desktopTypes'
import {
  listLiveDesignSystems,
  onLiveSourcesChanged,
  triggerLiveBuild,
} from '../../lib/localMachine'
import {
  LocalManifestRegisterCard,
  pickLocalManifest,
  type SelectedManifest,
} from '../desktop/LocalManifestRegisterCard'
import { computeRowStatus, type StatusVariant } from '../desktop/onThisMacStatus'
import { SetupCommandPanel } from '../desktop/SetupCommandPanel'
import { setupCommandPanelKey } from '../desktop/setupCommandButton'
import { withCode } from '../buildFailureText'
import { FirstUseShell } from './FirstUseShell'
import { Button, Card, Row, Stack, StatusDot, Text } from '../../ui'

const DOT_TONE: Record<StatusVariant, 'success' | 'warning' | 'error' | 'muted'> = {
  live: 'success',
  building: 'warning',
  failed: 'error',
  foreign: 'warning',
  pending: 'muted',
}

/**
 * Inline first-use screen (`/w/$workspaceId/start?view=manifest`) for users
 * who already have a `statecraft.yaml` in a local repository. Avoids detouring
 * through `/design-systems` by picking, registering, and watching the first
 * local build in place.
 */
export function RegisterLocalManifest({
  workspaceId,
  onBack,
  onOpenProjects,
}: {
  workspaceId: Id<'workspaces'>
  onBack: () => void
  onOpenProjects: () => void
}) {
  const [picked, setPicked] = useState<{
    manifest: SelectedManifest
    error: string | null
  } | null>(null)
  const [registeredSlug, setRegisteredSlug] = useState<string | null>(null)
  const [row, setRow] = useState<LiveDsRow | null>(null)
  const [rebuilding, setRebuilding] = useState(false)
  const [statusError, setStatusError] = useState<string | null>(null)

  const refetchRow = useCallback(async () => {
    if (!registeredSlug) return
    try {
      const all = await listLiveDesignSystems()
      const found =
        all.find(
          (r) =>
            r.workspaceId === workspaceId &&
            r.slug === registeredSlug &&
            r.category === 'liveOnThisMachine',
        ) ?? null
      setRow(found)
      setStatusError(null)
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e))
    }
  }, [registeredSlug, workspaceId])

  useEffect(() => {
    if (!registeredSlug) return
    let unlisten: (() => void) | undefined
    let cancelled = false
    void refetchRow()
    void onLiveSourcesChanged(() => {
      void refetchRow()
    }).then((u) => {
      if (cancelled) u()
      else unlisten = u
    })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [registeredSlug, refetchRow])

  const handleChoose = async () => {
    setStatusError(null)
    try {
      const result = await pickLocalManifest()
      if (!result) return
      setPicked(result)
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleRebuild = async () => {
    if (!registeredSlug) return
    setRebuilding(true)
    setStatusError(null)
    try {
      await triggerLiveBuild(workspaceId, registeredSlug)
      await refetchRow()
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e))
    } finally {
      setRebuilding(false)
    }
  }

  const status = row ? computeRowStatus(row) : null
  const isLive = status?.variant === 'live'
  const isFailed = status?.variant === 'failed'

  return (
    <FirstUseShell
      heading="Connect a statecraft.yaml"
      lede="Pick the statecraft.yaml in your repository. Statecraft builds your components locally and watches for changes."
      onBack={onBack}
    >
      <Stack gap={5}>
        {registeredSlug ? (
          <Card tone="quiet" padding={4.5}>
            <Stack gap={3}>
              <Row gap={2} align="center">
                <StatusDot tone={status ? DOT_TONE[status.variant] : 'muted'} />
                <Text size="md" weight="medium">
                  {row?.displayName ?? registeredSlug}
                </Text>
              </Row>

              <Stack gap={1.5}>
                <Text
                  as="div"
                  size="sm"
                  tone={isFailed ? 'error' : isLive ? 'primary' : 'secondary'}
                >
                  {status
                    ? isFailed
                      ? withCode(status.label)
                      : status.label
                    : 'Starting first build…'}
                </Text>

                {status?.failure?.detail ? (
                  <Text as="div" size="xs" mono preWrap breakAll tone="secondary">
                    {status.failure.detail}
                  </Text>
                ) : null}

                {status?.failure?.suggestion ? (
                  <Text as="div" size="xs" tone="secondary">
                    {status.failure.suggestion}
                  </Text>
                ) : null}

                {status?.suggestion ? (
                  <Text as="div" size="xs" tone="secondary">
                    {status.suggestion}
                  </Text>
                ) : null}

                {status?.command ? (
                  <SetupCommandPanel
                    key={setupCommandPanelKey(status.command)}
                    command={status.command}
                    target={{ workspaceId, slug: registeredSlug }}
                    onFinished={() => void refetchRow()}
                  />
                ) : null}

                {statusError ? (
                  <Text as="div" size="xs" tone="error">
                    {statusError}
                  </Text>
                ) : null}
              </Stack>

              <Row gap={2} wrap>
                {isLive ? (
                  <Button variant="primary" onClick={onOpenProjects}>
                    Open Projects
                  </Button>
                ) : null}

                {isFailed ? (
                  <>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={rebuilding}
                      onClick={() => void handleRebuild()}
                    >
                      {rebuilding ? 'Rebuilding…' : 'Try again'}
                    </Button>
                    <Button variant="secondary" size="sm" asChild>
                      <Link
                        to="/w/$workspaceId/design-systems"
                        params={{ workspaceId }}
                      >
                        View build details
                      </Link>
                    </Button>
                  </>
                ) : null}

                {!isLive ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setRegisteredSlug(null)
                      setRow(null)
                      setPicked(null)
                    }}
                  >
                    Choose another file
                  </Button>
                ) : null}
              </Row>
            </Stack>
          </Card>
        ) : picked ? (
          <LocalManifestRegisterCard
            key={picked.manifest.manifestPath}
            workspaceId={workspaceId}
            manifest={picked.manifest}
            initialError={picked.error}
            submitLabel="Register & build"
            submittingLabel="Registering…"
            cancelLabel="Choose another file"
            onCancel={() => setPicked(null)}
            onRegistered={(slug) => setRegisteredSlug(slug)}
          />
        ) : (
          <Stack gap={3}>
            <Row>
              <Button variant="primary" onClick={() => void handleChoose()}>
                Choose statecraft.yaml…
              </Button>
            </Row>
            <Text as="p" size="xs" tone="secondary">
              Point at an existing <code>statecraft.yaml</code> on this computer. Statecraft will
              register it, run the first build, and keep your components in sync on save.
            </Text>
          </Stack>
        )}
      </Stack>
    </FirstUseShell>
  )
}
