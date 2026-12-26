// Run view for a design-system preview build.
// Preview runs are not refinable (rebuild from current edits instead), so no prompt box is shown.

import type { ReactNode } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { Button, Icon, IconTile, Page, Stack, Text } from '../ui';
import { OutboundRunView } from '../components/outbound/OutboundRunView';
import { buildRunPhases, runStatusFromPhases } from '../components/outbound/runStepper';
// Shared with the design system Pending edits card.
import {
  PHASE_LABEL,
  describePreviewFailure,
} from '../components/componentEditing/previewPhases';

const ORDER = ['prepare', 'read', 'write', 'verify', 'build', 'ready'];
const LABELS: Record<string, string> = {
  prepare: 'Prepare',
  read: 'Read components',
  write: 'Apply edits',
  verify: 'Verify',
  build: 'Build preview',
  ready: 'Done',
};

/**
 * Map run state to the stepper phase key.
 * Checks currentPhase before status because preview runs coarsen status to
 * 'building' across the middle phases (see preview/processRun.ts).
 */
function phaseKeyFor(status: string, currentPhase?: string): string {
  if (status === 'idle' || status === 'done') return 'ready';
  switch (currentPhase) {
    case 'connecting_folder':
    case 'cloning_repo':
      return 'prepare';
    case 'reading_project':
      return 'read';
    case 'generating':
      return 'write';
    case 'verifying':
    case 'verify_failed':
      return 'verify';
    case 'building_preview':
    case 'preview_build_failed':
    case 'no_tree':
      return 'build';
    case 'preview_built':
    case 'no_changes':
    case 'cancelled':
      return 'ready';
    default:
      return status === 'queued' ? 'prepare' : 'write';
  }
}

export function PreviewRunRoute() {
  const { workspaceId, runId } = useParams({
    from: '/w/$workspaceId/preview-build/$runId',
  });
  const rId = runId as Id<'runs'>;
  const run = useQuery(api.designSystemPreviewRuns.getById, { runId: rId });
  const turns = useQuery(api.designSystemPreviewRuns.listTurns, { runId: rId });
  const cancel = useMutation(api.designSystemPreviewRuns.cancel);

  const breadcrumb = [
    { label: 'Activity', to: `/w/${workspaceId}/activity` },
    { label: 'Preview build' },
  ];

  const running =
    run?.status === 'queued' || run?.status === 'building' || run?.status === 'cancel_requested';
  // A preview exists only when previewDesignSystemId was published (matches getStatusForDesignSystem).
  const finished = run?.status === 'idle' || run?.status === 'done';
  const built = finished && !!run?.previewDesignSystemId;
  const noChanges = finished && !run?.previewDesignSystemId;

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
              <Link to="/w/$workspaceId/design-systems" params={{ workspaceId }}>
                Back to design systems
              </Link>
            </div>
          ) : (
            (() => {
              const backToDs = (
                <Button asChild variant="primary">
                  <Link
                    to="/w/$workspaceId/design-systems/$dsId"
                    params={{ workspaceId, dsId: run.designSystemId }}
                  >
                    Back to the design system
                  </Link>
                </Button>
              );
              const componentList =
                run.coveredComponents.map((c) => c.componentName).join(', ') || 'no components';

              const phases = buildRunPhases({
                order: ORDER,
                labels: LABELS,
                currentKey: phaseKeyFor(run.status, run.currentPhase),
                failed: run.status === 'failed',
                sublabel: run.status === 'cancel_requested' ? 'cancelling' : undefined,
              });

              const failed = run.status === 'failed';
              let cardStatus = runStatusFromPhases({
                phases,
                isLive: running,
                failed,
                succeeded: built,
                text:
                  run.status === 'cancel_requested'
                    ? 'Cancel requested.'
                    : run.currentPhase === 'cancelled'
                      ? 'Build cancelled.'
                      : ((run.currentPhase && PHASE_LABEL[run.currentPhase]) ?? 'Working…'),
              });
              let actions: ReactNode = undefined;
              if (failed) {
                // Distinguish check failures from preview build failures since verify does not run the preview build.
                const failure = describePreviewFailure(run.currentPhase);
                cardStatus = {
                  tone: 'error',
                  lead: `${failure.headline}.`,
                  text: `${failure.detail} Nothing was published, and the previous preview (if any) is untouched.`,
                };
                actions = backToDs;
              } else if (noChanges) {
                cardStatus = {
                  tone: 'neutral',
                  lead: 'No changes were needed.',
                  text: "Your edited components already match the design system's real source, so there was nothing to apply and no preview to build. The reasoning below explains what was compared.",
                };
                actions = backToDs;
              } else if (built) {
                cardStatus = {
                  tone: 'success',
                  lead: 'Preview built.',
                  text: 'Any project using this design system can now switch to Preview to see these changes everywhere they land.',
                };
                actions = backToDs;
              }

              return (
                <OutboundRunView
                  mark={
                    <IconTile size={52} tone="tint">
                      <Icon name="play" size={24} />
                    </IconTile>
                  }
                  title="Preview build"
                  summary={
                    <>
                      Applying {componentList} to your design system&rsquo;s real source.
                    </>
                  }
                  phases={phases}
                  cardStatus={cardStatus}
                  actions={actions}
                  isLive={running}
                  updatedAt={run.updatedAt}
                  startedAt={run.createdAt}
                  status={run.status}
                  errorDetail={failed ? run.lastError : undefined}
                  turns={turns ?? []}
                  onCancel={async () => {
                    await cancel({ runId: rId });
                  }}
                />
              );
            })()
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}
