// Run view for a Figma import run.
//
// Follows the same nav contract and body shape as the other run pages:
// `AppShell chrome="detail"` + an Activity breadcrumb, the run card (identity,
// phases, cancel while active, and a result line that turns into "Open
// project" once frames have landed), then the activity log.
//
// The one thing this page owns that the others don't is the frame picker. A
// Figma import is two worker invocations with the user in between: the first
// enumerates the file's frames and stops at `awaiting_pick`; the user chooses;
// `markFramesPicked` mints the project and re-queues the run, and the second
// invocation rebuilds each picked frame as a canvas frame. The picker rides
// `OutboundRunView`'s `afterStepper` slot so it sits below the run card rather
// than pushing it off the top of the page.
//
// There is deliberately no refinement box. Each frame gets its own fresh agent
// rather than one continuing conversation, so there is no thread to refine —
// you refine by editing the frames it produced, on the canvas.

import { useEffect, useState, type ReactNode } from 'react';
import { FigmaLogoIcon } from '@radix-ui/react-icons';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Doc, Id } from '../../backend/_generated/dataModel';
import type { RunOf } from '../../backend/lib/runs';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { OutboundRunView } from '../components/outbound/OutboundRunView';
import { buildRunPhases, runStatusFromPhases } from '../components/outbound/runStepper';
import { Button, Card, Checkbox, IconTile, Notice, Page, Row, Stack, Text, TextLink, type RunFact } from '../ui';
import {
  describeFigmaFailure,
  describeFigmaPhase,
  whichFigmaPhaseFailed,
} from '../components/figmaImport/figmaPhases';
import { useFigmaAccess } from '../components/figmaImport/useFigmaAccess';
import { ServerAgentKeyNotice } from '../components/account/ServerAgentKeyNotice';
import { useCodingAgentRoute } from '../components/runs/useCodingAgentRoute';
import { desktopAppLink } from '../lib/desktop';
import { canManageLocalMachine } from '../lib/localMachine';
import { isMacPlatform } from '../lib/platformKeys';
import { runWasCancelled } from '../../backend/lib/runCancel';

type FigmaRun = RunOf<'figmaImport'>;

// The same four steps as journey import, which has the same shape (survey →
// user picks → build). Shared keys, Figma-specific labels — the precedent every
// other run page follows.
const ORDER = ['survey', 'pick', 'build', 'ready'];
const LABELS: Record<string, string> = {
  survey: 'Read file',
  pick: 'Pick frames',
  build: 'Build',
  ready: 'Done',
};

// `ready` rather than journey's "refine or open" reading: an idle Figma run has
// nothing further to do here.
function phaseKeyFor(run: FigmaRun): string {
  if (runWasCancelled(run)) return run.projectId ? 'build' : 'survey';
  switch (run.status) {
    case 'queued':
    case 'surveying':
      return 'survey';
    case 'awaiting_pick':
      return 'pick';
    case 'building':
      return 'build';
    case 'idle':
    case 'done':
      return 'ready';
    case 'failed':
      return whichFigmaPhaseFailed(run.currentPhase);
    case 'cancel_requested':
      // A cancel before the project exists is still in the survey half.
      return run.projectId ? 'build' : 'survey';
    default:
      return 'survey';
  }
}

export function FigmaImportRoute() {
  const { workspaceId, runId } = useParams({ from: '/w/$workspaceId/figma-import/$runId' });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;

  const run = useQuery(api.figmaImports.getById, { runId: rId });
  const turns = useQuery(api.figmaImports.listTurns, { runId: rId });

  // Bounce when this server has no Figma app (backend/lib/figmaAccess.ts) rather
  // than render a run page whose Cancel and pick actions the server will
  // refuse.
  const navigate = useNavigate();
  const figmaAllowed = useFigmaAccess();
  useEffect(() => {
    if (figmaAllowed === false) {
      navigate({ to: '/w/$workspaceId', params: { workspaceId: wsId }, replace: true });
    }
  }, [figmaAllowed, navigate, wsId]);

  const breadcrumb = [
    { label: 'Activity', to: `/w/${workspaceId}/activity` },
    { label: run?.figmaFileName ?? 'Figma import' },
  ];

  if (figmaAllowed !== true) return null;

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          {run === undefined ? (
            <Text as="div" tone="secondary">Loading run…</Text>
          ) : run === null ? (
            <NotFound workspaceId={wsId} />
          ) : (
            <RunDetail run={run} turns={turns ?? []} workspaceId={wsId} />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}

function NotFound({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  return (
    <Stack align="start">
      <Stack gap={2} paddingBottom={4}>
        <Text as="h1" size="2xl" weight="semibold">Run not found</Text>
        <Text as="p" tone="secondary">
          This Figma-import run does not exist or you do not have access to it.
        </Text>
      </Stack>
      <TextLink asChild>
        <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
          ← Back to activity
        </Link>
      </TextLink>
    </Stack>
  );
}

function RunDetail({
  run,
  turns,
  workspaceId,
}: {
  run: FigmaRun;
  turns: Doc<'runTurns'>[];
  workspaceId: Id<'workspaces'>;
}) {
  const cancel = useMutation(api.figmaImports.cancel);

  const cancelled = runWasCancelled(run);
  const failed = run.status === 'failed' && !cancelled;
  const done = (run.status === 'idle' || run.status === 'done') && !cancelled;
  const building = run.status === 'building';
  const awaitingPick = run.status === 'awaiting_pick';
  // NOT `awaiting_pick`: nothing is running then, and a live ribbon would run an
  // elapsed timer and a pulsing dot while the run waits on the user.
  const isLive =
    run.status === 'queued' ||
    run.status === 'surveying' ||
    building ||
    run.status === 'cancel_requested';

  const pickedCount = run.frames.filter((f) => f.picked).length;
  const failure = failed ? describeFigmaFailure(run.currentPhase) : null;

  const phases = buildRunPhases({
    order: ORDER,
    labels: LABELS,
    currentKey: phaseKeyFor(run),
    failed: failed || cancelled,
    sublabel: run.status === 'cancel_requested' ? 'cancelling' : undefined,
    awaitingUser: awaitingPick,
  });

  const openProject = (label: string, variant: 'primary' | 'secondary') =>
    run.projectId ? (
      <Button asChild variant={variant}>
        <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
          {label}
        </Link>
      </Button>
    ) : undefined;

  // The project is minted at the pick step, before a single frame commits, so
  // this can't key on `projectId` alone to mean "ready" — it would claim success
  // the instant the build started. Status drives the framing; the link stays
  // available throughout, because frames land live and watching is useful.
  let cardStatus = runStatusFromPhases({
    phases,
    isLive,
    failed,
    succeeded: done,
    text:
      run.status === 'cancel_requested'
        ? 'Cancel requested.'
        : done
          ? pickedCount
            ? `${pickedCount} frame${pickedCount === 1 ? '' : 's'} rebuilt on the canvas.`
            : 'Imported.'
          : (describeFigmaPhase(run.currentPhase) ?? 'Working…'),
  });
  let actions: ReactNode = undefined;
  // The worker's own error, when the verdict in the status line is ours.
  let errorDetail = failed ? run.lastError : undefined;
  if (cancelled) {
    cardStatus = {
      tone: 'neutral',
      lead: 'Cancelled.',
      text: run.projectId
        ? 'You cancelled this run. Frames built before then stay in the project.'
        : 'You cancelled this run before it built any frames.',
    };
    actions = openProject('Open project →', 'secondary');
  } else if (failure) {
    cardStatus = run.projectId
      ? {
          tone: 'error',
          lead: 'Partly imported.',
          text: 'Some frames were committed before the run stopped. Open the project to see what landed.',
        }
      : { tone: 'error', lead: `${failure.headline}.`, text: failure.detail };
    if (run.projectId) {
      errorDetail = `${failure.headline}. ${failure.detail}${run.lastError ? `\n\n${run.lastError}` : ''}`;
    }
    actions = openProject('Open project →', 'primary');
  } else if (done && run.projectId) {
    cardStatus = {
      tone: 'success',
      lead: 'Frames imported.',
      text: 'Your Figma frames were recreated as canvas frames. Open the project to refine them.',
    };
    actions = openProject('Open project →', 'primary');
  }

  const facts: RunFact[] = [
    { label: run.figmaFileKey, mono: true },
    { label: run.figmaNodeId ? 'Selection' : 'Whole file' },
  ];
  if (run.frames.length > 0) {
    facts.push({ label: `${pickedCount || run.frames.length} of ${run.frames.length} frames` });
  }
  facts.push({ label: run.framework === 'vue' ? 'Vue' : 'React' });
  facts.push({
    label: (
      <TextLink asChild>
        <a href={`https://www.figma.com/design/${run.figmaFileKey}`} target="_blank" rel="noreferrer">
          Open in Figma ↗
        </a>
      </TextLink>
    ),
  });

  return (
    <OutboundRunView
      mark={
        <IconTile size={52} tone="tint">
          <FigmaLogoIcon width={24} height={24} />
        </IconTile>
      }
      title={run.figmaFileName ?? 'Figma import'}
      facts={facts}
      phases={phases}
      cardStatus={cardStatus}
      actions={actions}
      isLive={isLive}
      updatedAt={run.updatedAt}
      startedAt={run.createdAt}
      status={run.status}
      errorDetail={errorDetail}
      turns={turns}
      afterStepper={
        awaitingPick ? (
          <FigmaFramePicker run={run} />
        ) : building && run.projectId ? (
          // Reassurance while the agent works: frames land on the canvas live.
          <Notice
            tone="accent"
            icon="layers"
            title="Rebuilding your frames."
            action={
              <Button asChild size="sm">
                <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
                  Watch on the canvas
                </Link>
              </Button>
            }
          >
            Frames land on the canvas as the agent commits them — you can open the project now and watch it fill in.
          </Notice>
        ) : undefined
      }
      onCancel={async () => {
        await cancel({ runId: run._id });
      }}
      // No `refine`: see the file header.
    />
  );
}

// The whole-file frame picker: a grid of enumerated frames (thumbnail + name),
// each selectable. Submit calls markFramesPicked, which mints one project and
// re-queues the run for the build phase.
function FigmaFramePicker({ run }: { run: FigmaRun }) {
  const markPicked = useMutation(api.figmaImports.markFramesPicked);
  const agentRoute = useCodingAgentRoute();
  const handoff = useQuery(api.localAgentTasks.forRun, { runId: run._id });
  const [picked, setPicked] = useState<Set<string>>(() => new Set(run.frames.map((f) => f.nodeId)));
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const toggle = (nodeId: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });

  const allSelected = picked.size === run.frames.length;
  const toggleAll = () =>
    setPicked(allSelected ? new Set() : new Set(run.frames.map((f) => f.nodeId)));
  const localMachine = canManageLocalMachine();
  const needsDesktopForHandoff = !!handoff && !localMachine;
  const needsKey = !handoff && !agentRoute.loading && agentRoute.route === 'needsKey';
  const blocked =
    handoff === undefined ||
    needsDesktopForHandoff ||
    (!handoff && (agentRoute.loading || needsKey));

  const submit = async () => {
    if (picked.size === 0) return;
    clearError();
    setSubmitting(true);
    try {
      if (handoff) await agentRoute.attach(run._id);
      await markPicked({ runId: run._id, frameNodeIds: [...picked] });
      if (handoff) await agentRoute.startAgent(run._id, 'figma_import', undefined, handoff.name);
      // No navigation needed — the reactive getById query re-renders this route
      // into the building phase as soon as the status flips.
    } catch (err) {
      handleError(err, 'Failed to start the build');
      setSubmitting(false);
    }
  };

  return (
    <Stack gap={3}>
      {needsDesktopForHandoff ? (
        <Notice
          tone="accent"
          icon="laptop"
          title={`Open in the desktop app to import with ${handoff.name}`}
          action={
            isMacPlatform() ? (
              <Button asChild size="sm">
                <a href={desktopAppLink(window.location.pathname)}>Open in the desktop app</a>
              </Button>
            ) : undefined
          }
        >
          {`This import uses ${handoff.name} on your computer. A web browser cannot start ${handoff.name}, so open this run in the Statecraft desktop app on that computer to import the selected frames.`}
        </Notice>
      ) : needsKey ? (
        <ServerAgentKeyNotice
          featureLabel="importing frames from Figma"
          desktopPath={window.location.pathname}
        />
      ) : null}
      <Card
        as="section"
        tone="raised"
        title="Pick frames to import"
        meta={`${run.frames.length} frame${run.frames.length === 1 ? '' : 's'} found. Each becomes one frame on the canvas.`}
        headerAction={
          <Button size="sm" onClick={toggleAll}>
            {allSelected ? 'Deselect all' : 'Select all'}
          </Button>
        }
        padding={4}
        footer={
          <>
            <Text as="div" size="sm" tone="tertiary">
              {`${picked.size} of ${run.frames.length} selected`}
            </Text>
            <Button
              variant="primary"
              onClick={submit}
              disabled={submitting || blocked || picked.size === 0}
            >
              {submitting ? 'Starting…' : `Import ${picked.size} frame${picked.size === 1 ? '' : 's'}`}
            </Button>
          </>
        }
      >
      {/* A selectable thumbnail grid. The library has no tile with a selected
          border or a fixed-aspect image well, so the grid, the tile and its
          preview stay hand-drawn here. */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
          gap: 'var(--space-3)',
        }}
      >
        {run.frames.map((f) => {
          const on = picked.has(f.nodeId);
          return (
            <button
              key={f.nodeId}
              type="button"
              onClick={() => toggle(f.nodeId)}
              style={{
                textAlign: 'left',
                padding: 0,
                background: 'var(--ink-1)',
                border: on ? '2px solid var(--accent)' : '1px solid var(--line-soft)',
                borderRadius: 'var(--r-card)',
                cursor: 'pointer',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div
                style={{
                  aspectRatio: '4 / 3',
                  background: 'var(--ink-0)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  overflow: 'hidden',
                }}
              >
                {f.thumbnailUrl ? (
                  <img
                    src={f.thumbnailUrl}
                    alt={f.name}
                    style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                  />
                ) : (
                  <Text size="xs" tone="secondary">No preview</Text>
                )}
              </div>
              <Row gap={2} paddingY={2} paddingX={3}>
                {/* The tile is the control; the box only shows its state. */}
                <Checkbox checked={on} readOnly tabIndex={-1} aria-hidden />
                <Text size="sm" weight="medium" truncate title={f.name}>
                  {f.name || 'Frame'}
                </Text>
              </Row>
            </button>
          );
        })}
      </div>
      </Card>
      {error && <ErrorBanner error={error} onDismiss={clearError} />}
    </Stack>
  );
}
