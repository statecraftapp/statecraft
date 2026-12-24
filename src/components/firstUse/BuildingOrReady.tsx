import { useQuery } from '../../../server/runtime/react';
import { Link } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { RunActivity } from '../runs/RunActivity';
import { RepoMark } from '../runs/RepoMark';
import { phasesForDsRun } from '../imports/dsImportPhases';
import { isDsImportAwaitingReview } from '../../../backend/lib/dsImportPublish';
import { FirstUseShell } from './FirstUseShell';
import { Button, Card, Row, RunCard, Stack, Text } from '../../ui';
import { repoSourceLabel } from '../../utils/repoSourceLabel';
import { CodingAgentStatus } from '../runs/CodingAgentStatus';
import { runtimeConfig } from '../../lib/runtimeConfig';

/**
 * The wait, and the hand-off out of first use.
 *
 * The run card is the product's own `RunCard` driven by the run page's own
 * `phasesForDsRun`, not a second derivation — two answers to "which phase is
 * this import in" would drift the first time a phase was renamed.
 *
 * What deliberately is NOT here: the refinement box, the nudge composer and
 * the Publish button. Those are the existing run page, which does them well; this
 * screen links to it rather than growing a second copy. First use ends when the
 * design system exists.
 */
export function BuildingOrReady({
  workspaceId,
  runId,
}: {
  workspaceId: Id<'workspaces'>;
  runId: Id<'runs'>;
}) {
  const run = useQuery(api.designSystemImports.getById, { runId });
  const turns = useQuery(api.designSystemImports.listTurns, { runId });
  const serverOptions = useQuery(api.signInOptions.get, {});

  if (run === undefined) {
    return (
      <FirstUseShell heading="Reading your code">
        <Text as="div" size="base" tone="secondary">
          Loading…
        </Text>
      </FirstUseShell>
    );
  }

  if (run === null) {
    return (
      <FirstUseShell
        heading="That import is gone"
        lede="The run no longer exists. Start again from the beginning."
      >
        <Row>
          <Button asChild variant="primary">
            <Link to="/w/$workspaceId/start" params={{ workspaceId }}>
              Start again
            </Link>
          </Button>
        </Row>
      </FirstUseShell>
    );
  }

  const { phases, isLive, elapsedSinceMs, status } = phasesForDsRun(run);

  const awaitingReview = isDsImportAwaitingReview(run);
  const published = run.status === 'done' && !!run.finalDesignSystemId;
  const failed = run.status === 'failed';

  const heading = published
    ? 'Your design system is ready'
    : awaitingReview
      ? 'Ready for you to review'
      : failed
        ? 'The import stopped'
        : `Reading ${run.repoSource.repo ?? run.repoSource.label ?? 'your code'}`;

  const lede = published
    ? 'Every project in this workspace can now render against your real components.'
    : awaitingReview
      ? run.codingAgent
        ? `${run.codingAgent.name} finished. Check what it found, then publish it to the workspace.`
        : 'The agent finished. Check what it found, then publish it to the workspace.'
      : failed
        ? 'Open the run to see what went wrong. You can correct it in plain English and try again.'
        : 'This usually takes about 10 minutes.';

  return (
    <FirstUseShell heading={heading} lede={lede} width={640}>
      <Stack gap={6}>
        {/* No Cancel here: cancelling is the run page's, like Publish. */}
        <RunCard
          mark={<RepoMark kind={run.repoSource.kind} />}
          title={run.proposedConfig?.name ?? repoSourceLabel(run.repoSource)}
          phases={phases}
          isLive={isLive}
          elapsedSinceMs={elapsedSinceMs}
          status={status}
        />
        <CodingAgentStatus
          runId={run._id}
          status={run.status}
          codingAgent={run.codingAgent}
          waitingForUser={awaitingReview}
        />
        {/* The agent's own account of what it is doing. A phase track and a
            clock say "something is happening"; ten minutes of that with no
            detail reads as a hang. This is the run page's own activity log,
            not a first-use copy of it — the refinement box and Publish still
            live only there. */}
        <RunActivity
          turns={turns ?? []}
          isLive={isLive}
          startedAt={run.createdAt}
          failed={failed}
        />

        {!published && !awaitingReview && !failed ? (
          <Card tone="outline" padding={4} paddingX={4.5}>
            <Text as="p" size="sm" tone="strong" lineHeight="relaxed">
              {run.codingAgent
                ? `${run.codingAgent.name} is doing this import on your computer. Keep it open until the import is ready for you to review.`
                : runtimeConfig().localMode
                ? 'You can leave this page. Keep Statecraft running until the import finishes.'
                : serverOptions?.email === true
                  ? 'You can close this tab. The import keeps running, and Statecraft will email you when it is ready.'
                  : 'You can close this tab. The import keeps running. You can find it on the Activity page.'}
            </Text>
          </Card>
        ) : null}

        <Row gap={2} wrap>
          {published ? (
            <Button asChild variant="primary">
              <Link to="/w/$workspaceId" params={{ workspaceId }}>
                Build your first screen
              </Link>
            </Button>
          ) : null}
          <Button asChild variant={published ? 'secondary' : 'primary'}>
            <Link
              to="/w/$workspaceId/design-system-import/$runId"
              params={{ workspaceId, runId }}
            >
              {awaitingReview ? 'Review and publish' : failed ? 'Open the run' : 'See full detail'}
            </Link>
          </Button>
        </Row>
      </Stack>
    </FirstUseShell>
  );
}
