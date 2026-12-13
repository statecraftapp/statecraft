// Run view for a component-import run (issue #164, the inline half).
//
// Follows the same nav contract as the other run pages: `AppShell
// chrome="detail"` + an Activity breadcrumb, the run card with live status and a
// result line that turns into "Open the component" once the project exists,
// then the activity log.
//
// This page also owns the folder-connection recovery (issue #244), which the
// others do not. A folder-served run reads the design system's source from the
// machine the user is sitting at, so it can fail for a reason no server-side
// retry can fix: the app was closed, the machine slept, the repo moved. That
// failure gets a specific message and a Reconnect button here, because this is
// where the user already is when it happens.

import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useParams } from '@tanstack/react-router';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { errorBeyondStatus, failedBuildStatus, firstLine } from '../components/imports/runStatus';
import { runWasCancelled } from '../../convex/lib/runCancel';
import { OutboundRunView } from '../components/outbound/OutboundRunView';
import { buildRunPhases, runStatusFromPhases } from '../components/outbound/runStepper';
import { Button, Icon, IconTile, Notice, Page, Row, Stack, Text, TextLink, type RunFact } from '../ui';
import { useErrorState } from '../hooks/useErrorState';
import {
  bindDesignSystemFolder,
  canImportFolder,
  folderImportPlace,
  pickImportFolder,
  serveFolderForDesignSystem,
} from '../lib/folderImport';

/** Failure phases that mean "we couldn't reach your machine", not "the code was wrong". */
const FOLDER_CONNECTION_PHASES = new Set([
  'folder_connect_failed',
  'folder_relay_unconfigured',
  'folder_missing_attempt',
]);

const ORDER = ['prepare', 'locate', 'build', 'ready'];
const LABELS: Record<string, string> = {
  prepare: 'Prepare',
  locate: 'Find the component',
  build: 'Rebuild as frames',
  ready: 'Done',
};

/**
 * Like the preview build, this table's `status` is coarse (`queued → building →
 * idle`) and all the detail rides `currentPhase`, so this reads the phase first
 * and uses `status` only for the terminals. Driving it off `status` would pin
 * the ribbon to one dot for the whole run.
 */
function phaseKeyFor(status: string, currentPhase?: string): string {
  if ((status === 'idle' || status === 'done') && currentPhase !== 'cancelled') return 'ready';
  if (currentPhase && FOLDER_CONNECTION_PHASES.has(currentPhase)) return 'prepare';
  switch (currentPhase) {
    case 'connecting_folder':
    case 'cloning_repo':
      return 'prepare';
    case 'locating_component':
      return 'locate';
    case 'component_located':
    case 'inlining':
    case 'project_minted':
      return 'build';
    default:
      return status === 'queued' ? 'prepare' : 'build';
  }
}

/** Phase → one plain sentence, matching the preview run page's treatment. */
const PHASE_LABEL: Record<string, string> = {
  connecting_folder: 'Reading the design system from your computer…',
  cloning_repo: 'Cloning the repository…',
  locating_component: 'Finding the component in your source…',
  component_located: 'Found it — reading its real source…',
  inlining: 'Rebuilding it as editable frames…',
  project_minted: 'Committing frames to the canvas…',
};

export function ComponentImportRoute() {
  const { workspaceId, runId } = useParams({
    from: '/w/$workspaceId/component-import/$runId',
  });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;
  const run = useQuery(api.componentImports.getById, { runId: rId });
  const turns = useQuery(api.componentImports.listTurns, { runId: rId });

  const breadcrumb = [
    { label: 'Activity', to: `/w/${workspaceId}/activity` },
    { label: run ? `Component: ${run.componentName}` : 'Component' },
  ];

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          {run === undefined ? (
            <Text as="div" tone="secondary">Loading run…</Text>
          ) : run === null ? (
            <div>
              <Text as="h1" size="2xl" weight="semibold">
                Run not found
              </Text>
              <Text as="p" tone="secondary">
                This component-edit run doesn&rsquo;t exist or you don&rsquo;t have access.
              </Text>
              {/* Back to Activity, matching the breadcrumb and the other six run
                  pages. This pointed at Design systems, so the "back" in the
                  crumb and the "back" in the body went to different places. */}
              <TextLink asChild>
                <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
                  ← Back to activity
                </Link>
              </TextLink>
            </div>
          ) : (
            <RunDetail run={run} turns={turns ?? []} workspaceId={wsId} />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}

function RunDetail({
  run,
  turns,
  workspaceId,
}: {
  run: NonNullable<ReturnType<typeof useQuery<typeof api.componentImports.getById>>>;
  turns: Doc<'runTurns'>[];
  workspaceId: Id<'workspaces'>;
}) {
  const cancel = useMutation(api.componentImports.cancel);
  const err = useErrorState();
  const [reconnecting, setReconnecting] = useState(false);

  const running = run.status === 'queued' || run.status === 'building';
  const isLive = !(run.status === 'idle' || run.status === 'done' || run.status === 'failed');
  const cancelled = runWasCancelled(run);
  const isReady = (run.status === 'idle' || run.status === 'done') && !cancelled;
  const isFolder = run.repoSource.kind === 'folder';
  const failed = run.status === 'failed' && !cancelled;
  const folderProblem =
    failed && !!run.currentPhase && FOLDER_CONNECTION_PHASES.has(run.currentPhase);

  const phases = buildRunPhases({
    order: ORDER,
    labels: LABELS,
    currentKey: phaseKeyFor(run.status, run.currentPhase),
    failed: failed || cancelled,
    sublabel: run.status === 'cancel_requested' ? 'cancelling' : undefined,
  });

  // Re-serve the folder and let the user retry. We cannot restart the failed run
  // (its attempt is spent), so this gets the daemon back at the relay and points
  // them at the Components list to press Edit again. That opens the same
  // component, because `create` is Edit-vs-Open.
  const reconnect = async () => {
    setReconnecting(true);
    err.clearError();
    try {
      const outcome = await serveFolderForDesignSystem({
        designSystemId: run.designSystemId,
        runId: run._id,
        runKind: 'componentImport',
      });
      if (outcome === 'needs-repick') {
        const picked = await pickImportFolder();
        if (!picked) return;
        await bindDesignSystemFolder({
          workspaceId,
          designSystemId: run.designSystemId,
          path: picked,
        });
      }
    } catch (e) {
      err.handleError(e, 'Could not reconnect to the folder');
    } finally {
      setReconnecting(false);
    }
  };

  const openComponent = (label: string, variant: 'primary' | 'secondary') =>
    run.projectId ? (
      <Button asChild variant={variant}>
        <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
          {label}
        </Link>
      </Button>
    ) : null;

  // The project is minted before the agent commits a single frame, so this
  // cannot key on `projectId` existing; that claimed "ready to edit" the
  // instant the run started. Status drives the framing. The link stays
  // available throughout, because the canvas fills in live and watching it
  // is useful.
  let cardStatus = runStatusFromPhases({
    phases,
    isLive,
    failed,
    succeeded: isReady,
    text:
      run.status === 'cancel_requested'
        ? 'Cancel requested.'
        : failed
          ? (firstLine(run.lastError) ?? 'The run stopped before it finished.')
          : ((run.currentPhase && PHASE_LABEL[run.currentPhase]) ?? 'Working…'),
  });
  let actions: ReactNode = undefined;
  if (cancelled) {
    cardStatus = {
      tone: 'neutral',
      lead: 'Cancelled.',
      text:
        run.frameCount > 0
          ? `You cancelled this run. ${run.frameCount} ${run.frameCount === 1 ? 'frame was' : 'frames were'} built first.`
          : 'You cancelled this run before it built any frames.',
    };
    if (run.frameCount > 0) actions = openComponent('Open the component', 'secondary');
  } else if (folderProblem) {
    // The one failure the user can act on from here, and the action is the
    // point: Reconnect when this editor can serve local folders, or where to
    // go when on a team server.
    const canServe = canImportFolder();
    const reason =
      firstLine(run.lastError) ??
      `Statecraft could not read this design system from ${folderImportPlace()}.`;
    cardStatus = {
      tone: 'error',
      lead: "Could not reach your folder.",
      text: canServe
        ? reason
        : `${reason} Run Statecraft locally or open the desktop app on the machine that has this folder, then try again.`,
    };
    actions = (
      <Row gap={2}>
        {openComponent('Open the component', 'secondary')}
        {canServe ? (
          <Button variant="primary" onClick={() => void reconnect()} disabled={reconnecting}>
            {reconnecting ? 'Reconnecting…' : 'Reconnect'}
          </Button>
        ) : null}
      </Row>
    );
  } else if (failed && run.projectId) {
    cardStatus = failedBuildStatus({
      frameCount: run.frameCount,
      lastError: run.lastError,
      componentName: run.componentName,
      agentStopped: run.currentPhase === 'agent_stopped',
    });
    if (run.frameCount > 0) actions = openComponent('Open the component', 'primary');
  } else if (isReady && run.projectId) {
    cardStatus = {
      tone: 'success',
      lead: `${run.componentName} is ready to edit.`,
      text: 'Its variants are frames on a canvas. Edits here are pending changes against the design system until you hand them off.',
    };
    actions = openComponent('Open the component', 'primary');
  }

  const facts: RunFact[] = [
    isFolder
      ? { label: run.repoSource.label ?? `a folder on ${folderImportPlace()}`, icon: 'folder' }
      : { label: run.repoSource.repo, mono: true },
  ];
  if (run.componentSourcePath) facts.push({ label: run.componentSourcePath, mono: true, icon: 'fileCode' });

  // The full error, unless the status line already holds all of it. A partly
  // built run's status is about the frames, so it always shows the reason here.
  const errorDetail = !failed
    ? undefined
    : run.projectId && run.frameCount > 0 && !folderProblem
      ? run.lastError
      : errorBeyondStatus(run.lastError);

  return (
    <OutboundRunView
      mark={
        <IconTile size={52} tone="tint">
          <Icon name="package" size={24} />
        </IconTile>
      }
      title={<>Editing {run.componentName}</>}
      facts={facts}
      phases={phases}
      cardStatus={cardStatus}
      actions={actions}
      isLive={isLive}
      updatedAt={run.updatedAt}
      startedAt={run.createdAt}
      status={run.status}
      errorDetail={errorDetail}
      queuedUserPrompts={run.queuedUserPrompts}
      turns={turns}
      afterStepper={
        <>
          {err.error ? <ErrorBanner error={err.error} onDismiss={err.clearError} /> : null}
          {running && run.projectId ? (
            // Reassurance while the agent works: frames land on the canvas live.
            <Notice
              tone="accent"
              icon="layers"
              title={`Building ${run.componentName}.`}
              action={
                <Button asChild size="sm">
                  <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
                    Watch on the canvas
                  </Link>
                </Button>
              }
            >
              Frames land on the canvas as the agent commits them — you can open it now and watch it fill in.
            </Notice>
          ) : null}
        </>
      }
      onCancel={async () => {
        await cancel({ runId: run._id });
      }}
      // No `refine`: a component edit is not refined through this page. You
      // edit the frames it produced, on the canvas.
    />
  );
}
