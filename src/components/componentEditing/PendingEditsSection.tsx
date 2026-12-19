// The design system's "what isn't in the repo yet" section (issue #164,
// decisions 6 + 9).
//
// Two things live here because they're the same subject:
//
//  - **Pending edits** — the workspace's shared list of components that have
//    been redesigned but not handed off. Shared, not personal (decision 9), so
//    Revert is worded as something everyone sees.
//  - **The preview build** — one named build per design system covering all of
//    those edits, which any project can then *view* against instead of Live. It
//    keeps the name "Preview" because that's what the canvas Live⇄Preview
//    switcher calls the thing it produces. To free the word up here, the live
//    component render further down the page (PreviewSection) is the section that
//    was renamed — to "Viewer".
//
// All of this lives in ONE card — heading, the pending-edit rows, then the
// preview state and Handoff as their own rows beneath. Both actions scope the
// whole set, so they sit at the foot of the card that holds it.
//
// **The card is a queue.** A pending edit is either in the built preview or
// waiting for one, and each row says which. That comparison is a fact, not an
// inference: `coveredComponents` is the set the build actually consumed, so a
// component missing from it demonstrably isn't previewable yet. The footer row
// is the state of the build itself rather than a standing description of what
// building is — see `describePreviewState` in ./previewPhases.
//
// The copy deliberately never implies the preview is live. It costs a full
// agent run plus install and build, and rebuilds are manual — a designer who
// thinks it auto-updates will review the wrong thing.
//
// There is still deliberately no "out of date" flag, and the queue is not one.
// Set membership ("this component isn't in the bundle") is knowable; CONTENT
// staleness ("the frames changed since the build") isn't — frame content lives
// in the Y.Doc, which leaves `projects.updatedAt` untouched, so the digest
// behind the old flag never moved. The copy carries that caveat statically
// instead: always true, and it needs no mechanism to stay that way.

import { Fragment, useState } from 'react'
import { CollectiveHandoffButton } from './CollectiveHandoffButton'
import { useMutation, useQuery } from '../../../server/runtime/react'
import { Link, useNavigate } from '@tanstack/react-router'
import { api } from '../../../convex/_generated/api'
import type { Id } from '../../../convex/_generated/dataModel'
import { useErrorState } from '../../hooks/useErrorState'
import { translateLocalError } from '../../utils/errorMessages'
import {
  bindDesignSystemFolder,
  canImportFolder,
  pickImportFolder,
  serveFolderForDesignSystem,
} from '../../lib/folderImport'
import {
  canManageLocalMachine,
  cancelLocalAgentImport,
  getLocalAgentImport,
  startLocalAgentImport,
  type LocalAgentRunSnapshot,
  type McpClientStatus,
} from '../../lib/localMachine'
import { McpCodingAgentsCard } from '../account/McpCodingAgentsCard'
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady'
import { ErrorBanner } from '../ErrorBanner'
import { LocalAgentImportRunBody } from '../firstUse/LocalAgentImportRunBody'
import { OutboundModalShell } from '../outbound/OutboundModalShell'
import {
  Button,
  Card,
  CopyField,
  Disclosure,
  Divider,
  Row,
  Stack,
  StatusDot,
  Tag,
  Text,
  TextLink,
} from '../../ui'
import { formatRelativeTime } from '../../lib/relativeTime'
import { desktopAppLink } from '../../lib/desktop'
import { isMacPlatform } from '../../lib/platformKeys'
import { runtimeConfig } from '../../lib/runtimeConfig'
import { RevertToLiveButton } from './ComponentsEditList'
import { PreviewBuildConfirm, DiscardPreviewConfirm } from './PreviewBuildConfirm'
import { describePreviewState, type PreviewCardTone } from './previewPhases'
import type { RepoSourceKind } from '../../types';

// The state row's dot. Neutral gets no dot at all, because "Preview" and
// "Building…" aren't verdicts. There's no error tone: a failed build isn't a
// state of the preview, and it's already reported by the Activity feed and the
// run page.
const TONE_DOT: Record<PreviewCardTone, 'success' | 'accent' | null> = {
  neutral: null,
  success: 'success',
  accent: 'accent',
}

export function PendingEditsSection({
  workspaceId,
  designSystemId,
  designSystemName,
  repoSourceKind,
  folderLabel,
}: {
  workspaceId: Id<'workspaces'>
  designSystemId: Id<'designSystems'>
  /** Named in the copy that says where to go and look at a built preview. */
  designSystemName: string
  /** `folder` ⇒ the build reads the repo from this machine (issue #244). */
  repoSourceKind?: RepoSourceKind
  /** What that folder is called, for the confirm dialog's copy. */
  folderLabel?: string
}) {
  const edits = useQuery(api.componentEdits.listForDesignSystem, { designSystemId })
  const workspaces = useQuery(api.workspaces.list)
  const status = useQuery(api.designSystemPreviewRuns.getStatusForDesignSystem, {
    designSystemId,
  })
  const buildPreview = useMutation(api.designSystemPreviewRuns.create)
  const discardPreview = useMutation(api.designSystemPreviewRuns.discard)
  const { ready: keyReady } = useAnthropicKeyReady()
  const localMachine = canManageLocalMachine()
  const [busy, setBusy] = useState(false)
  const [confirmBuild, setConfirmBuild] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [agentModalOpen, setAgentModalOpen] = useState(false)
  const [busyClientId, setBusyClientId] = useState<string | null>(null)
  const [agentRun, setAgentRun] = useState<LocalAgentRunSnapshot | null>(null)
  const err = useErrorState()
  const agentErr = useErrorState()
  const navigate = useNavigate()

  // Keep the coding-agent run modal mounted even after the last pending edit
  // clears on publish, so the designer sees the green completion verdict before
  // dismissing.
  if ((!edits || edits.length === 0) && !agentModalOpen) return null
  const editRows = edits ?? []
  const workspaceRef =
    workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId

  const startAgentWithFolder = async (clientId: string, folder: string) => {
    agentErr.clearError()
    setBusyClientId(clientId)
    try {
      const snap = await startLocalAgentImport({
        client: clientId,
        folder,
        workspaceRef,
        task: {
          kind: 'component_edits',
          designSystemId,
          clearPendingEdits: true,
        },
      })
      setAgentRun(snap)
    } catch (e) {
      agentErr.setError(translateLocalError(e, 'Could not start coding agent'))
    } finally {
      setBusyClientId(null)
    }
  }

  const handlePickAndApplyWithAgent = async (client: McpClientStatus) => {
    agentErr.clearError()
    setBusyClientId(client.id)
    try {
      const folder = await pickImportFolder()
      if (!folder) {
        setBusyClientId(null)
        return
      }
      await bindDesignSystemFolder({
        workspaceId,
        designSystemId,
        path: folder,
      }).catch(() => undefined)
      await startAgentWithFolder(client.id, folder)
    } catch (e) {
      agentErr.setError(translateLocalError(e, 'Could not start coding agent'))
      setBusyClientId(null)
    }
  }

  const activeRun = status?.activeRun ?? null
  const preview = status?.preview ?? null
  const building = !!activeRun || busy

  // The queue. Which components the built bundle actually contains is a fact we
  // already have — `coveredComponents` is the set the build consumed — so a
  // pending edit that isn't in it demonstrably isn't previewable yet. That is
  // the honest half of staleness: it can't tell you a frame changed since the
  // build (frame content lives in the Y.Doc, which is why the old staleness
  // flag was deleted), but it always fires on the case that actually happens —
  // somebody edited another component after the build.
  const covered = new Set(preview?.coveredComponents ?? [])
  const waiting = editRows.filter((e) => !covered.has(e.componentName))
  // Waiting first: the queue reads top-down as "still to do, then done". The
  // server already sorts alphabetically and Array#sort is stable, so that
  // ordering survives inside each group.
  const orderedEdits = preview
    ? [...editRows].sort(
        (a, b) => Number(covered.has(a.componentName)) - Number(covered.has(b.componentName)),
      )
    : editRows

  const cardState = describePreviewState({
    activeRun: activeRun ? { runId: activeRun.runId, currentPhase: activeRun.currentPhase } : null,
    preview: preview
      ? { runId: preview.runId, coveredComponents: preview.coveredComponents }
      : null,
    lastNoChange: status?.lastNoChange ?? null,
    waiting: waiting.map((e) => e.componentName),
    totalEdits: editRows.length,
    designSystemName,
    builtAgo: preview ? formatRelativeTime(preview.builtAt) : null,
  })

  const dotTone = TONE_DOT[cardState.tone]

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    err.clearError()
    try {
      await fn()
    } catch (e) {
      err.handleError(e, 'Preview build failed to start')
    } finally {
      setBusy(false)
    }
  }

  /**
   * Start a build, and — for a folder-served design system — get the daemon to
   * the relay first (issue #244).
   *
   * The preview build MATERIALIZES the whole repo rather than streaming reads,
   * because it has to install and compile. Without this the worker reaches
   * `connecting_folder`, finds nobody at the relay, and fails on the pairing
   * timeout: the same serve-then-go ordering the inline and handoff paths use.
   */
  const startBuild = async () => {
    await run(async () => {
      const { runId } = await buildPreview({ designSystemId })
      if (repoSourceKind === 'folder' && canImportFolder()) {
        const outcome = await serveFolderForDesignSystem({
          designSystemId,
          runId,
          runKind: 'designSystemPreview',
        })
        if (outcome === 'needs-repick') {
          const picked = await pickImportFolder()
          if (picked) {
            await bindDesignSystemFolder({ workspaceId, designSystemId, path: picked })
            await serveFolderForDesignSystem({
              designSystemId,
              runId,
              runKind: 'designSystemPreview',
            })
          }
        }
      }
      // Go to the run page, like every other agent run does (the two Handoff
      // destinations both navigate on create). A preview build takes minutes
      // and can fail in ways only its transcript explains, which is why it has
      // a run page at all — leaving the user on the design-system page hides
      // that behind a status line and gives them nothing to cancel from.
      //
      // AFTER the serve, never before: navigating unmounts this component, and
      // for a folder-served system the serve above is what puts the daemon on
      // the relay. Jumping first strands the run at `connecting_folder` until
      // it fails on the pairing timeout. Unconditional past that point — if the
      // user dismissed the folder picker the run is already doomed, and the run
      // page is where that becomes visible and cancellable.
      navigate({ to: '/w/$workspaceId/preview-build/$runId', params: { workspaceId, runId } })
    })
  }

  return (
    <Stack as="section" gap={10}>
      <Stack>
        {/* Failing to *start* a build isn't part of the object, so it sits above
            the card rather than inside it. */}
        {err.error && <ErrorBanner error={err.error} onDismiss={err.clearError} />}

        {/* ONE card: heading, the rows, and the actions that operate on them.
            These were three fragments stacked loose on the page background, which
            left the rows visually divorced from everything you could do to them.

            NO overflow: hidden. The Handoff button lives at the foot of this card
            and its menu opens downwards; a clipping card would eat the menu. (It
            is a portalled popover now, but the card still must not clip.) */}
        <Card tone="plain" padding={0}>
          {/* --- Header band ----------------------------------------------- */}
          <Row align="start" justify="between" gap={4} paddingY={4} paddingX={4.5}>
            <Stack gap={1.5}>
              {/* The type recipe the section headers below use (--fs-md /
                  --fw-semibold), so this reads as the same header dialect, just
                  seated on a card instead of on the page. */}
              <Text as="h2" size="md" weight="semibold">
                Pending edits
              </Text>
              <Text as="p" size="sm" tone="secondary">
                These are changes to the design system that only exist in Statecraft.
                {runtimeConfig().localMode ? null : ' Everyone in this workspace sees them.'}
              </Text>
            </Stack>

            {/* Just the count on the right — the mono meta that titles every other
                section on this page. Build and Handoff are their own rows below,
                so the header carries no action. */}
            <Stack noShrink>
              <Text size="xs" tone="secondary" mono truncate>
                {editRows.length} not yet in the repo
              </Text>
            </Stack>
          </Row>
          <Divider />

          {/* --- Rows ------------------------------------------------------- */}
          {orderedEdits.map((e, i) => (
            <Fragment key={e.projectId}>
              <Row justify="between" gap={4} paddingY={3} paddingX={4.5}>
                <div>
                  <Text as="div" size="base" weight="medium">
                    {e.componentName}
                  </Text>
                  <Text as="div" size="xs" tone="secondary">
                    {e.componentSourcePath || 'Source file: not recorded'}
                  </Text>
                </div>
                <Row gap={2}>
                  {preview && (
                    <Row justify="end" minWidth="9.5rem">
                      {covered.has(e.componentName) ? (
                        <Tag tone="success">✓ In preview</Tag>
                      ) : (
                        <Tag>Waiting for preview</Tag>
                      )}
                    </Row>
                  )}
                  <Button asChild variant="ghost" size="sm">
                    <Link
                      to="/w/$workspaceId/p/$projectId"
                      params={{ workspaceId, projectId: e.projectId }}
                    >
                      Open
                    </Link>
                  </Button>
                  <RevertToLiveButton
                    designSystemId={designSystemId}
                    componentName={e.componentName}
                  />
                </Row>
              </Row>
              {i < editRows.length - 1 && <Divider />}
            </Fragment>
          ))}

          {/* --- Action rows ------------------------------------------------ */}
          {/* Build and Handoff are each their OWN row of the card — left-hand
              title + description, button pinned right — so they read the same way
              as the component rows above (label left, action right) rather than as
              a detached box.

              The build is still called "Preview" here — it's what feeds the
              canvas Live⇄Preview switcher, a real product interaction. The live
              component render further down the page is the one renamed (to
              "Viewer"), so the word means exactly one thing on this page. */}
          {localMachine ? (
            <>
              <Divider />
              <Row align="start" justify="between" gap={4} paddingY={4} paddingX={4.5}>
                <Stack grow gap={1}>
                  <Text as="div" size="base" weight="medium">
                    Apply &amp; publish locally
                  </Text>
                  <Text as="p" size="sm" tone="secondary">
                    Your coding agent copies {editRows.length === 1 ? 'this component edit' : `all ${editRows.length} component edits`}{' '}
                    into the repository on this computer, checks the build and publishes it again.
                  </Text>
                </Stack>
                <Stack noShrink>
                  <Button
                    variant={!keyReady ? 'primary' : 'secondary'}
                    onClick={() => {
                      agentErr.clearError()
                      setAgentModalOpen(true)
                    }}
                  >
                    Apply with coding agent…
                  </Button>
                </Stack>
              </Row>
            </>
          ) : (
            <>
              <Divider />
              <Row align="start" justify="between" gap={4} paddingY={4} paddingX={4.5}>
                <Stack grow gap={2}>
                  <Stack gap={1}>
                    <Text as="div" size="base" weight="medium">
                      Apply &amp; publish locally
                    </Text>
                    <Text as="p" size="sm" tone="secondary">
                      To apply {editRows.length === 1 ? 'this edit' : `all ${editRows.length} edits`} directly
                      in a local checkout without an Anthropic API key, ask your coding agent over{' '}
                      <code>statecraft mcp</code>
                      {isMacPlatform() ? ' or open the desktop app' : ''}.
                    </Text>
                  </Stack>
                  <Disclosure summary="Apply from a terminal coding agent">
                    <Stack gap={2} paddingTop={2}>
                      <Text as="p" size="xs" tone="secondary" lineHeight="normal">
                        Connect once with{' '}
                        <code>
                          statecraft login --server {runtimeConfig().editorOrigin ?? window.location.origin} &amp;&amp; statecraft mcp install
                        </code>
                        , then run in your repository:
                      </Text>
                      <CopyField
                        size="sm"
                        label="Ask your coding agent"
                        value={`Apply pending Statecraft component edits for designSystemId ${designSystemId} and republish with clearPendingEdits: true`}
                      />
                    </Stack>
                  </Disclosure>
                </Stack>
                {isMacPlatform() ? (
                  <Stack noShrink>
                    <Button asChild variant="secondary" size="sm">
                      <a href={desktopAppLink(window.location.pathname)}>Open in the desktop app</a>
                    </Button>
                  </Stack>
                ) : null}
              </Row>
            </>
          )}

          {(!localMachine || keyReady || !!preview || !!activeRun) && (
            <>
              <Divider />

              <Row align="start" justify="between" gap={4} paddingY={4} paddingX={4.5}>
                <Stack grow gap={2}>
                  <Stack gap={1.5}>
                    <Stack gap={1}>
                      <Row gap={2}>
                        {dotTone && <StatusDot tone={dotTone} />}
                        <Row align="baseline" gap={2} wrap>
                          <Text as="div" size="base" weight="medium">
                            {cardState.title}
                          </Text>
                          {cardState.meta && (
                            <Text size="xs" tone="secondary" mono>
                              {cardState.meta}
                            </Text>
                          )}
                        </Row>
                      </Row>

                      <Text as="p" size="sm" tone="secondary">
                        {cardState.body}
                      </Text>
                    </Stack>

                    {cardState.quietNote && (
                      <Text as="p" size="sm" tone="tertiary">
                        {cardState.quietNote}
                      </Text>
                    )}
                  </Stack>

                  {cardState.link && (
                    <Text as="p" size="sm" tone="secondary">
                      <TextLink asChild>
                        <Link
                          to="/w/$workspaceId/preview-build/$runId"
                          params={{ workspaceId, runId: cardState.link.runId }}
                        >
                          {cardState.link.label}
                        </Link>
                      </TextLink>
                    </Text>
                  )}
                </Stack>

                <Row gap={2} noShrink wrap justify="end">
                  {cardState.primary.action === 'watch' ? (
                    <Button asChild variant="primary">
                      <Link
                        to="/w/$workspaceId/preview-build/$runId"
                        params={{ workspaceId, runId: cardState.primary.runId }}
                      >
                        {cardState.primary.label}
                      </Link>
                    </Button>
                  ) : (
                    <Button
                      variant={cardState.primary.emphasis}
                      disabled={building}
                      onClick={() => setConfirmBuild(true)}
                    >
                      {cardState.primary.label}
                    </Button>
                  )}
                  {cardState.showDiscard && (
                    <Button variant="ghost" disabled={busy} onClick={() => setConfirmDiscard(true)}>
                      Discard preview
                    </Button>
                  )}
                </Row>
              </Row>
            </>
          )}

          {/* Handoff row — hidden mid-build, same as before: you can't hand off
              while a preview is in flight. */}
          {!activeRun && (
            <>
              <Divider />
              <Row align="start" justify="between" gap={4} paddingY={4} paddingX={4.5}>
                <Stack grow gap={1}>
                  <Text as="div" size="base" weight="medium">
                    Handoff
                  </Text>
                  <Text as="p" size="sm" tone="secondary">
                    Send all {editRows.length} component{editRows.length === 1 ? '' : 's'} on together —
                    as one pull request, issue, local folder update, or plan.
                  </Text>
                </Stack>
                <Stack noShrink>
                  <CollectiveHandoffButton
                    workspaceId={workspaceId}
                    designSystemId={designSystemId}
                    componentCount={editRows.length}
                  />
                </Stack>
              </Row>
            </>
          )}
        </Card>
      </Stack>

      {agentModalOpen && (
        <OutboundModalShell
          title={`Apply component edits to ${designSystemName}`}
          subtitle="Port every pending visual component edit into the repository source files, verify the Vite bundle, and republish Live."
          onClose={() => {
            setAgentModalOpen(false)
            setAgentRun(null)
          }}
          footer={
            <Button
              onClick={() => {
                setAgentModalOpen(false)
                setAgentRun(null)
              }}
            >
              {agentRun?.state === 'succeeded' ? 'Done' : 'Close'}
            </Button>
          }
        >
          {agentRun ? (
            <LocalAgentImportRunBody
              initialSnapshot={agentRun}
              pollRun={getLocalAgentImport}
              cancelRun={cancelLocalAgentImport}
              onSnapshotChange={setAgentRun}
              onBack={() => setAgentRun(null)}
              onRetry={(clientId, folder) => void startAgentWithFolder(clientId, folder)}
              succeededStatusText="Live component bundle updated and pending edits cleared."
            />
          ) : (
            <Stack gap={3}>
              {agentErr.error ? (
                <ErrorBanner
                  error={agentErr.error}
                  onDismiss={agentErr.clearError}
                  compact
                />
              ) : null}
              <McpCodingAgentsCard
                onPickAndRun={(client) => void handlePickAndApplyWithAgent(client)}
                busyClientId={busyClientId}
                runActionLabel="Choose folder & publish…"
              />
              <Disclosure summary="Already working in an open terminal or another MCP client?">
                <Stack gap={2} paddingTop={2}>
                  <CopyField
                    size="sm"
                    label="Ask your coding agent"
                    value={`Apply pending Statecraft component edits for designSystemId ${designSystemId} and republish with clearPendingEdits: true`}
                  />
                </Stack>
              </Disclosure>
            </Stack>
          )}
        </OutboundModalShell>
      )}

      {confirmBuild && (
        <PreviewBuildConfirm
          componentNames={editRows.map((e) => e.componentName)}
          isRebuild={!!preview}
          repoSourceKind={repoSourceKind}
          folderLabel={folderLabel}
          busy={busy}
          onCancel={() => setConfirmBuild(false)}
          onConfirm={() => {
            setConfirmBuild(false)
            void startBuild()
          }}
        />
      )}

      {confirmDiscard && (
        <DiscardPreviewConfirm
          busy={busy}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => {
            setConfirmDiscard(false)
            void run(() => discardPreview({ designSystemId }))
          }}
        />
      )}

      {/* Empty last child: the gap above it is the 40px the section ends on. */}
      <div aria-hidden />
    </Stack>
  )
}
