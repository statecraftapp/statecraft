import { useMemo, useState, type ReactNode } from 'react';
import { RunActivity } from '../components/runs/RunActivity';
import { CodingAgentStatus } from '../components/runs/CodingAgentStatus';
import { RunErrorNotice } from '../components/runs/RunErrorNotice';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Doc, Id } from '../../backend/_generated/dataModel';
import type { RunOf } from '../../backend/lib/runs';
import { runWasCancelled } from '../../backend/lib/runCancel';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { firstLine, type RunStatus } from '../components/imports/runStatus';
import {
  Button,
  Card,
  Checkbox,
  Composer,
  GroupedList,
  GroupedRow,
  Icon,
  IconTile,
  Notice,
  Page,
  RunCard,
  Stack,
  Tag,
  Text,
  TextLink,
  type ImportPhase,
  type ImportPhaseState,
  type RunFact,
} from '../ui';
import { repoSourceLabel } from '../utils/repoSourceLabel';

export function JourneyImportRoute() {
  const { workspaceId, runId } = useParams({
    from: '/w/$workspaceId/journey-import/$runId',
  });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;

  const run = useQuery(api.journeyImports.getById, { runId: rId });
  const turns = useQuery(api.journeyImports.listTurns, { runId: rId });

  const crumbLabel =
    run?.targetedJourney?.name ?? (run ? repoSourceLabel(run.repoSource) : 'Journey import');
  const breadcrumb = [
    { label: 'Activity', to: `/w/${workspaceId}/activity` },
    { label: crumbLabel },
  ];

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
    <Stack gap={2}>
      <Text as="h1" size="2xl" weight="semibold">Run not found</Text>
      <Stack gap={4} align="start">
        <Text as="p" tone="secondary">
          This journey-import run does not exist or you do not have access to it.
        </Text>
        <TextLink asChild>
          <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
            ← Back to activity
          </Link>
        </TextLink>
      </Stack>
    </Stack>
  );
}

type Run = RunOf<'journeyImport'>;
type Turn = Doc<'runTurns'>;

function RunDetail({
  run,
  turns,
  workspaceId,
}: {
  run: Run;
  turns: Turn[];
  workspaceId: Id<'workspaces'>;
}) {
  const isTerminal = run.status === 'idle' || run.status === 'done' || run.status === 'failed';
  const isActive = run.status === 'queued' || run.status === 'building' || run.status === 'surveying';

  const hasPending = isActive && run.queuedUserPrompts.some((p) => p.consumedAt === undefined);
  const hasPicker = run.status === 'awaiting_pick';
  const hasChildren = isSurveyParentWithChildren(run);
  // The status line has room for the error's first line; the rest shows here.
  const errorDetail =
    isTerminal && run.lastError && firstLine(run.lastError) !== run.lastError.trim()
      ? run.lastError
      : undefined;

  return (
    <Stack align="center">
      <Stack gap={7} width="100%" maxWidth={1040}>
        <JourneyRunCard run={run} workspaceId={workspaceId} />

        <CodingAgentStatus
          runId={run._id}
          status={run.status}
          codingAgent={run.codingAgent}
          waitingForUser={run.status === 'awaiting_pick'}
        />

        {errorDetail ? <RunErrorNotice message={errorDetail} /> : null}

        {isActive && run.projectId ? (
          // Reassurance while the agent works: states land on the canvas live.
          <Notice
            tone="accent"
            icon="layers"
            title="Agent working — canvas updates live."
            action={
              <Button asChild size="sm">
                <Link
                  to="/w/$workspaceId/p/$projectId"
                  params={{ workspaceId, projectId: run.projectId }}
                >
                  Open
                </Link>
              </Button>
            }
          >
            States stream onto the project canvas as the agent commits them — open it to watch.
          </Notice>
        ) : null}

        {hasPending ? <PendingQueueBanner run={run} /> : null}

        {hasPicker ? <JourneyPicker run={run} workspaceId={workspaceId} /> : null}

        {hasChildren ? <ChildRunDashboard run={run} workspaceId={workspaceId} /> : null}

        {run.status === 'idle' && run.projectId && !runWasCancelled(run) ? <RefinementInput runId={run._id} /> : null}

        <RunActivity
          turns={turns}
          isLive={isActive}
          startedAt={run.createdAt}
          failed={run.status === 'failed'}
          composer={isActive ? <LiveInterventionInput runId={run._id} codingAgentName={run.codingAgent?.name} /> : undefined}
        />
      </Stack>
    </Stack>
  );
}

type JourneyPhaseKey = 'survey' | 'pick' | 'build' | 'ready';

function isSurveyRun(run: Run): boolean {
  return !run.parentRunId && !run.targetedJourney;
}

function phasesForRun(run: Run): {
  order: JourneyPhaseKey[];
  labels: Record<JourneyPhaseKey, string>;
} {
  // Journey import has no publish/finish gate — the build landing IS the finish
  // line, and the run then rests at `idle` (refinement-ready) indefinitely. So
  // "Ready" is the terminal; refining is an action you take there, not a later
  // step the run ever advances to on its own.
  const labels: Record<JourneyPhaseKey, string> = {
    survey: 'Survey',
    pick: 'Pick',
    build: 'Build',
    ready: 'Ready',
  };
  return {
    order: isSurveyRun(run)
      ? ['survey', 'pick', 'build', 'ready']
      : ['build', 'ready'],
    labels,
  };
}

function journeyStepperState(run: Run): {
  phases: ImportPhase[];
  description: string;
  descriptionTone: 'neutral' | 'error' | 'success';
  isLive: boolean;
  /** The run card's status line, derived from the run, never from `isLive`. */
  status: RunStatus;
} {
  const { order, labels } = phasesForRun(run);

  let currentKey: JourneyPhaseKey;
  let failedKey: JourneyPhaseKey | undefined;
  let description: string;
  let descriptionTone: 'neutral' | 'error' | 'success' = 'neutral';
  let isLive = false;
  let sublabel: string | undefined;
  // The step is waiting on the person: picking journeys.
  let awaitingUser = false;
  let statusText: string | undefined;

  const inflightDefault: JourneyPhaseKey = order[0];
  const cancelled = runWasCancelled(run);

  if (cancelled) {
    // Mark the step the run had reached when it was cancelled.
    currentKey = run.projectId && order.includes('build') ? 'build' : inflightDefault;
    failedKey = currentKey;
    description = run.projectId
      ? 'You cancelled this run. Anything it built stays in the project.'
      : 'You cancelled this run before it built anything.';
  } else if (run.status === 'queued') {
    currentKey = inflightDefault;
    isLive = true;
    description = 'Queued — waiting for a worker';
  } else if (run.status === 'surveying') {
    currentKey = 'survey';
    isLive = true;
    description = run.codingAgent
      ? `${run.codingAgent.name} is looking for journeys in the code`
      : 'Surveying the repo for candidate journeys';
  } else if (run.status === 'building' && run.codingAgent) {
    // The user's own coding agent (`backend/agentRuns.ts`).
    currentKey = 'build';
    isLive = true;
    description =
      run.currentPhase === 'agent_started'
        ? `${run.codingAgent.name} is reading the code`
        : `${run.codingAgent.name} is writing the states. They appear on the canvas as it works`;
  } else if (run.status === 'awaiting_pick') {
    currentKey = 'pick';
    description = 'Pick the journeys to import';
    awaitingUser = true;
  } else if (run.status === 'building') {
    currentKey = 'build';
    isLive = true;
    description = (() => {
      switch (run.currentPhase) {
        case 'worker_claimed':
          return 'Worker claimed — preparing';
        case 'cloning_repo':
          return 'Cloning repository';
        case 'project_minted':
          return 'Project minted — starting agent';
        case 'agent_running':
          return 'Agent working — states will appear live';
        default:
          return 'Building…';
      }
    })();
  } else if (run.status === 'idle') {
    // Terminal-but-open: the journey is imported and usable. Refine via the box
    // below, or open the project — both live at this final step.
    currentKey = 'ready';
    description = 'Imported — refine below, or open the project.';
    descriptionTone = 'success';
  } else if (run.status === 'done') {
    // Survey parents land here after picks (children build on their own rows).
    currentKey = 'ready';
    description = 'Imported';
    descriptionTone = 'success';
  } else if (run.status === 'failed') {
    failedKey = whichJourneyPhaseFailed(run, order);
    currentKey = failedKey;
    description = run.lastError ? `Failed: ${run.lastError}` : 'Failed';
    descriptionTone = 'error';
    // A long error keeps its first line here; the full text sits below the card.
    statusText = firstLine(run.lastError);
  } else if (run.status === 'cancel_requested') {
    currentKey = whichJourneyPhaseInFlight(run, order);
    description = 'Cancel requested';
    sublabel = 'cancelling';
  } else {
    currentKey = inflightDefault;
    description = run.status;
  }

  const currentIdx = order.indexOf(currentKey);
  const phases: ImportPhase[] = order.map((key, idx) => {
    let state: ImportPhaseState;
    if (failedKey && key === failedKey) state = 'failed';
    else if (idx < currentIdx) state = 'done';
    // "Ready" is a terminal success state, not in-progress — when it's the
    // current step, render it complete (✓) rather than active.
    else if (idx === currentIdx) state = currentKey === 'ready' ? 'done' : 'current';
    else state = 'pending';
    return {
      key,
      label: labels[key],
      state,
      sublabel: idx === currentIdx ? sublabel : undefined,
      awaitingUser: idx === currentIdx && awaitingUser ? true : undefined,
    };
  });

  const tone: RunStatus['tone'] = isLive
    ? 'live'
    : descriptionTone === 'error'
      ? 'error'
      : descriptionTone === 'success'
        ? 'success'
        : awaitingUser
          ? 'turn'
          : 'neutral';
  const lead = cancelled ? 'Cancelled' : descriptionTone === 'error' ? 'Failed' : labels[currentKey];
  const status: RunStatus = { tone, lead: `${lead}.`, text: statusText ?? description };

  return { phases, description, descriptionTone, isLive, status };
}

function whichJourneyPhaseFailed(
  run: Run,
  order: JourneyPhaseKey[],
): JourneyPhaseKey {
  // A failure with a project already minted is a post-build (refinement)
  // failure — surface it on the terminal step, which exists in every order.
  if (run.projectId) return 'ready';
  if (order.includes('survey') && (run.currentPhase === 'surveying' || run.journeys.length === 0)) {
    return 'survey';
  }
  return order.includes('build') ? 'build' : order[0];
}

function whichJourneyPhaseInFlight(
  run: Run,
  order: JourneyPhaseKey[],
): JourneyPhaseKey {
  if (run.status === 'surveying' && order.includes('survey')) return 'survey';
  if (run.status === 'awaiting_pick' && order.includes('pick')) return 'pick';
  if (run.status === 'building') return 'build';
  if (run.status === 'idle') return 'ready';
  return order[0];
}

function JourneyRunCard({
  run,
  workspaceId,
}: {
  run: Run;
  workspaceId: Id<'workspaces'>;
}) {
  // Was an inline github-vs-else ternary that rendered the literal strings
  // `<github>` / `<local>` at users when a field was absent.
  const repoLabel = useMemo(() => repoSourceLabel(run.repoSource), [run.repoSource]);
  const derived = journeyStepperState(run);
  const isActive = run.status === 'queued' || run.status === 'building' || run.status === 'surveying';

  const facts: RunFact[] = [
    { label: repoLabel, mono: run.repoSource.kind !== 'folder' },
  ];
  if (run.repoSource.ref) facts.push({ label: run.repoSource.ref, mono: true, icon: 'gitBranch' });
  if (run.parentRunId) {
    facts.push({
      label: (
        <>
          Part of a journey survey.{' '}
          <TextLink asChild>
            <Link
              to="/w/$workspaceId/journey-import/$runId"
              params={{ workspaceId, runId: run.parentRunId }}
            >
              ← View all picks
            </Link>
          </TextLink>
        </>
      ),
    });
  }

  // The imported result folds into the card: its status line and Open project.
  let status = derived.status;
  let actions: ReactNode = undefined;
  const cancelled = runWasCancelled(run);
  if ((run.status === 'idle' || run.status === 'done') && run.projectId && !cancelled) {
    status = {
      tone: 'success',
      lead: 'Journey imported.',
      text: 'You can now edit its states and transitions in the project.',
    };
    actions = (
      <Button asChild variant="primary">
        <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
          Open project →
        </Link>
      </Button>
    );
  } else if ((run.status === 'failed' || cancelled) && run.projectId) {
    // A failed refinement or a cancelled run still leaves the project there to open.
    actions = (
      <Button asChild variant="primary">
        <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
          Open
        </Link>
      </Button>
    );
  }

  return (
    <RunCard
      mark={
        <IconTile size={52} tone="tint">
          <Icon name={isSurveyRun(run) ? 'route' : 'layers'} size={24} />
        </IconTile>
      }
      title={run.targetedJourney?.name ?? 'Journey survey'}
      facts={facts}
      summary={run.targetedJourney?.summary}
      cancel={isActive ? <CancelButton run={run} /> : undefined}
      phases={derived.phases}
      isLive={derived.isLive}
      elapsedSinceMs={derived.isLive ? run.updatedAt : undefined}
      status={status}
      actions={actions}
    />
  );
}

function JourneyPicker({
  run,
  workspaceId,
}: {
  run: Run;
  workspaceId: Id<'workspaces'>;
}) {
  const markPicked = useMutation(api.journeyImports.markJourneysPicked);
  const navigate = useNavigate();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const toggle = (id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (picked.size === 0) return;
    setSubmitting(true);
    clearError();
    try {
      const { childRunIds } = await markPicked({
        parentRunId: run._id,
        journeyIds: [...picked],
      });
      // Land on the first child run — it's the one the user is most likely
      // watching first. The picker row stays accessible via the back link.
      if (childRunIds[0]) {
        navigate({
          to: '/w/$workspaceId/journey-import/$runId',
          params: { workspaceId, runId: childRunIds[0] },
        });
      }
    } catch (err) {
      handleError(err, 'Failed to start picks');
      setSubmitting(false);
    }
  };

  const n = run.journeys.length;
  const estStates = run.journeys
    .filter((j) => picked.has(j.id))
    .reduce((sum, j) => sum + j.estStateCount, 0);

  return (
    <Stack gap={3}>
      <GroupedList
        title="Pick journeys to import"
        meta={
          run.codingAgent
            ? `${run.codingAgent.name} found ${n} ${n === 1 ? 'journey' : 'journeys'}. It builds each one you pick as a project, one after another.`
            : `The agent found ${n} user-facing ${n === 1 ? 'journey' : 'journeys'} in this repo. Each pick spawns its own build — they run in parallel.`
        }
        footer={
          <>
            <Text as="div" size="sm" tone="tertiary">
              {picked.size === 0
                ? 'Select at least one journey'
                : `${picked.size} selected · about ${estStates} states`}
            </Text>
            <Button
              variant="primary"
              onClick={handleSubmit}
              disabled={picked.size === 0 || submitting}
            >
              {submitting
                ? 'Starting…'
                : picked.size === 0
                  ? 'Import journeys'
                  : picked.size === 1
                    ? 'Import 1 journey'
                    : `Import ${picked.size} journeys`}
            </Button>
          </>
        }
      >
        {run.journeys.map((j) => (
          <JourneyPickerRow
            key={j.id}
            journey={j}
            checked={picked.has(j.id)}
            onToggle={() => toggle(j.id)}
          />
        ))}
      </GroupedList>
      {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
    </Stack>
  );
}

// A survey parent that has been picked is identifiable by: not a child, has
// proposed journeys, and at least one of them carries a `childRunId`. After
// markJourneysPicked the parent's status flips to 'done', so we can't rely
// on status — pick state lives in the journeys array.
function isSurveyParentWithChildren(run: Run): boolean {
  if (run.parentRunId) return false;
  if (run.journeys.length === 0) return false;
  return run.journeys.some((j) => j.picked && j.childRunId);
}

function ChildRunDashboard({
  run,
  workspaceId,
}: {
  run: Run;
  workspaceId: Id<'workspaces'>;
}) {
  const picks = run.journeys.filter((j) => j.picked && j.childRunId);
  return (
    <GroupedList
      title="Journeys produced"
      meta={`${picks.length} ${picks.length === 1 ? 'journey' : 'journeys'}`}
    >
      {picks.map((j) =>
        j.childRunId ? (
          <ChildRunStrip
            key={j.id}
            journeyName={j.name}
            estStateCount={j.estStateCount}
            childRunId={j.childRunId}
            workspaceId={workspaceId}
          />
        ) : null,
      )}
    </GroupedList>
  );
}

// Per-child status → subline and pill: the calm "produced" list. A
// refinement-ready (idle) child reads as an accent "waiting on you" row.
function childStripView(child: Run | null | undefined): {
  tone: 'success' | 'accent' | 'error' | 'neutral';
  subline: string;
  pill: string;
} {
  if (child === undefined) return { tone: 'neutral', subline: 'Loading…', pill: 'Loading' };
  if (child === null) return { tone: 'neutral', subline: 'Run not found', pill: 'Missing' };
  if (runWasCancelled(child)) return { tone: 'neutral', subline: 'You cancelled this build', pill: 'Cancelled' };
  switch (child.status) {
    case 'queued':
      return { tone: 'accent', subline: 'Queued for a build', pill: 'Queued' };
    case 'building': {
      const phase =
        child.currentPhase === 'cloning_repo'
          ? 'Cloning the repo'
          : child.currentPhase === 'project_minted'
            ? 'Project minted — building states'
            : child.currentPhase === 'agent_running'
              ? 'Agent building states'
              : 'Building';
      return { tone: 'accent', subline: phase, pill: 'Building…' };
    }
    case 'idle':
      return { tone: 'accent', subline: 'Built — refine it or leave as is', pill: 'Ready' };
    case 'done':
      return { tone: 'success', subline: 'Built into the project', pill: 'Done' };
    case 'failed':
      return { tone: 'error', subline: firstLine(child.lastError) ?? 'Build failed', pill: 'Failed' };
    case 'cancel_requested':
      return { tone: 'neutral', subline: 'Cancelling…', pill: 'Cancelling' };
    default:
      return { tone: 'neutral', subline: child.status, pill: child.status };
  }
}

function ChildRunStrip({
  journeyName,
  estStateCount,
  childRunId,
  workspaceId,
}: {
  journeyName: string;
  estStateCount: number;
  childRunId: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
}) {
  const child = useQuery(api.journeyImports.getById, { runId: childRunId });
  const v = childStripView(child);

  return (
    <GroupedRow
      asChild
      title={journeyName}
      meta={`~${estStateCount} states`}
      status={v.subline}
      trailing={
        <Tag pill tone={v.tone}>
          {v.pill}
        </Tag>
      }
    >
      <Link
        to="/w/$workspaceId/journey-import/$runId"
        params={{ workspaceId, runId: childRunId }}
      />
    </GroupedRow>
  );
}

function CancelButton({ run }: { run: Run }) {
  const cancel = useMutation(api.journeyImports.cancel);
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const isCancelRequested = run.status === 'cancel_requested';

  const handleClick = async () => {
    if (submitting || isCancelRequested) return;
    const ok = window.confirm(
      run.codingAgent
        ? `Cancel this import? ${run.codingAgent.name} stops the next time it checks in. States it has already written stay in the project.`
        : 'Cancel this import? The agent stops after its current step. States it has already written stay in the project.',
    );
    if (!ok) return;
    setSubmitting(true);
    clearError();
    try {
      await cancel({ runId: run._id });
    } catch (err) {
      handleError(err, 'Cancel failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Stack align="end" gap={1.5}>
      <Button size="sm" onClick={handleClick} disabled={submitting || isCancelRequested}>
        {isCancelRequested
          ? 'Cancelling at next turn…'
          : submitting
            ? 'Cancelling…'
            : 'Cancel run'}
      </Button>
      {error ? (
        <Stack maxWidth={360}>
          <ErrorBanner error={error} onDismiss={clearError} compact />
        </Stack>
      ) : null}
    </Stack>
  );
}

function PendingQueueBanner({ run }: { run: Run }) {
  const pending = run.queuedUserPrompts.filter((p) => p.consumedAt === undefined);
  if (pending.length === 0) return null;
  return (
    <Notice tone="accent" icon="clock" title={`Queued for next turn (${pending.length}).`}>
      The agent will see these as soon as it finishes its current turn.
      <Stack gap={1.5} paddingTop={2}>
        {pending.map((p) => (
          <Text key={p.id} as="div" size="base" preWrap>
            {p.text}
          </Text>
        ))}
      </Stack>
    </Notice>
  );
}

function LiveInterventionInput({ runId, codingAgentName }: { runId: Id<'runs'>; codingAgentName?: string }) {
  const append = useMutation(api.journeyImports.appendQueuedPrompt);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    clearError();
    try {
      await append({ runId, text: trimmed });
      setText('');
    } catch (err) {
      handleError(err, 'Failed to queue prompt');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Composer
      label="Send the agent an instruction"
      sendLabel="Send to agent"
      value={text}
      onChange={setText}
      onSubmit={() => {
        void handleSubmit();
      }}
      submitting={submitting}
      disabled={submitting}
      error={error ? `${error.title}: ${error.message}` : null}
      placeholder={
        codingAgentName
          ? `Send ${codingAgentName} an instruction, such as "Leave out the email check". It sees it the next time it reports progress.`
          : 'Send the agent an instruction, such as "Leave out the email check". It sees it after its current step.'
      }
    />
  );
}

function RefinementInput({ runId }: { runId: Id<'runs'> }) {
  const submit = useMutation(api.journeyImports.submitRefinement);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    clearError();
    try {
      await submit({ runId, text: trimmed });
      // Mutation flipped status idle→queued. The route re-renders
      // automatically through useQuery; the input disappears once status is
      // no longer 'idle'. Clear our local state for the next refinement.
      setText('');
    } catch (err) {
      handleError(err, 'Failed to submit refinement');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card
      as="section"
      tone="raised"
      title="Ask for a change"
      meta={submitting ? 'Sending…' : 'The agent makes the change live and lands back here when done'}
    >
      <Composer
        inset
        label="Refine the project"
        sendLabel="Send refinement"
        value={text}
        onChange={setText}
        onSubmit={() => {
          void handleSubmit();
        }}
        submitting={submitting}
        disabled={submitting}
        error={error ? `${error.title}: ${error.message}` : null}
        placeholder='Ask for additions or tweaks, e.g. "Add an empty-results state and a transition from idle when the search returns nothing."'
      />
    </Card>
  );
}

type ProposedJourney = Run['journeys'][number];

function JourneyPickerRow({
  journey,
  checked,
  onToggle,
}: {
  journey: ProposedJourney;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <GroupedRow
      as="label"
      alignTop
      leadSize={20}
      lead={<Checkbox size="lg" checked={checked} onChange={onToggle} />}
      title={journey.name}
      meta={`~${journey.estStateCount} states`}
      status={journey.summary}
      details={
        journey.keyFiles.length > 0 ? (
          <>
            {journey.keyFiles.map((f) => (
              <Tag key={f} mono>
                {f}
              </Tag>
            ))}
          </>
        ) : undefined
      }
    />
  );
}
