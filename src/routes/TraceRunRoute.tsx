import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import type { FunctionReturnType } from '../../server/runtime/server';
import { Link, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { useFollowUpWithAgent } from '../components/runs/useCodingAgentRoute';
import { ErrorBanner } from '../components/ErrorBanner';
import { Button, Callout, Card, CodeBlock, Disclosure, ErrorBlock, Eyebrow, Page, Row, RunHeader, Stack, Text, TextLink, Textarea } from '../ui';
import { useErrorState } from '../hooks/useErrorState';
import { runWasCancelled } from '../../backend/lib/runCancel';

// The source of a capture as one short line — the host for a real address,
// since the full URL is unbounded. Mirrors `captureLabel` in backend/activity.ts
// so the run header and the Activity row agree on what a run is called.
function captureLabel(capture: { kind: string; url?: string | null }): string {
  if (capture.kind === 'html') return 'Pasted HTML';
  if (!capture.url) return 'a page';
  try {
    return new URL(capture.url).host || capture.url;
  } catch {
    return capture.url;
  }
}

// Run view for a Trace run (issue #225). Inbound like journey-import: shows the
// capture source, live status, the transcript, and — once a project exists —
// a link to the canvas that fills in live as the agent commits the frame.
export function TraceRunRoute() {
  const { workspaceId, runId } = useParams({ from: '/w/$workspaceId/trace/$runId' });
  const wsId = workspaceId as Id<'workspaces'>;
  const rId = runId as Id<'runs'>;
  const run = useQuery(api.traceRuns.getById, { runId: rId });
  const turns = useQuery(api.traceRuns.listTurns, { runId: rId });

  const crumbLabel =
    run?.captureTitle || (run ? captureLabel(run.capture) : null) || 'Trace';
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
    <Stack gap={4}>
      <Stack gap={2}>
        <Text as="h1" size="2xl" weight="semibold">
          Run not found
        </Text>
        <Text as="p" tone="secondary">
          This Trace run does not exist or you do not have access to it.
        </Text>
      </Stack>
      {/* A plain block keeps the link inline, so its hit area stays the text. */}
      <div>
        <TextLink asChild>
          <Link to="/w/$workspaceId/activity" params={{ workspaceId }}>
            ← Back to activity
          </Link>
        </TextLink>
      </div>
    </Stack>
  );
}

// The getById query augments the row with `screenshotUrl` + an elided capture.
type TraceRunView = NonNullable<FunctionReturnType<typeof api.traceRuns.getById>>;
type Turn = { _id: string; role: string; kind: string; content: string; turnIndex: number };

function RunDetail({
  run,
  turns,
  workspaceId,
}: {
  run: TraceRunView;
  turns: Turn[];
  workspaceId: Id<'workspaces'>;
}) {
  const isActive = run.status === 'queued' || run.status === 'capturing' || run.status === 'building';
  const isTerminal = run.status === 'idle' || run.status === 'done' || run.status === 'failed';
  // The run landed a frame. `projectId` is read off the row (not the flag) at
  // the use site so TS narrows it without an assertion.
  const cancelled = runWasCancelled(run);
  const isSettled = (run.status === 'idle' || run.status === 'done') && !cancelled;

  // The header has room for the whole address; only pasted HTML has none.
  const sourceLabel = run.capture.kind === 'html' ? 'Pasted HTML' : run.capture.url ?? 'a page';

  return (
    <>
      <RunHeader
        title={run.captureTitle || 'Tracing a page'}
        // Traced sources are raw URLs, which have no break opportunities.
        breakAll
      >
        <strong>Source:</strong> {sourceLabel}
        {run.capture.note ? (
          <>
            <br />
            <strong>Focus:</strong> {run.capture.note}
          </>
        ) : null}
      </RunHeader>

      <Stack gap={6}>
        {isSettled && run.projectId ? (
          <Callout
            tone="accent"
            icon={<TraceResultIcon />}
            title="Page rebuilt in your design system"
            meta={captureLabel(run.capture)}
            note="Not a clone of the original — a real frame built from your components, tokens, and text styles, editable on the canvas."
            actions={
              <Button asChild variant="primary">
                <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
                  Open project →
                </Link>
              </Button>
            }
          />
        ) : (
          <StatusBanner run={run} workspaceId={workspaceId} />
        )}

        {run.screenshotUrl ? (
          <Stack gap={2}>
            <Eyebrow>captured source</Eyebrow>
            {/* A plain block keeps the image inline, as it sat before. */}
            <div>
              <img
                src={run.screenshotUrl}
                alt="Captured page"
                style={{
                  maxWidth: '100%',
                  maxHeight: 420,
                  borderRadius: 'var(--r-card)',
                  border: 'var(--bw) solid var(--line-soft)',
                }}
              />
            </div>
          </Stack>
        ) : null}

        {isActive ? <CancelButton runId={run._id} status={run.status} /> : null}

        <TranscriptList turns={turns} />

        {isSettled && run.status === 'idle' && run.projectId ? <RefinementInput runId={run._id} /> : null}

        {isTerminal && !cancelled && run.lastError ? (
          <ErrorBlock message={run.lastError} />
        ) : null}
      </Stack>
    </>
  );
}

// The viewfinder from the Activity row's KindIcon, at callout size — the two
// surfaces should be recognisably the same thing.
function TraceResultIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 9V5.6A1.6 1.6 0 0 1 5.6 4H9" />
      <path d="M15 4h3.4A1.6 1.6 0 0 1 20 5.6V9" />
      <path d="M20 15v3.4a1.6 1.6 0 0 1-1.6 1.6H15" />
      <path d="M9 20H5.6A1.6 1.6 0 0 1 4 18.4V15" />
      <path d="M8.5 12h7" />
    </svg>
  );
}

function StatusBanner({ run, workspaceId }: { run: TraceRunView; workspaceId: Id<'workspaces'> }) {
  const cancelled = runWasCancelled(run);
  const description = (() => {
    if (cancelled) return 'Cancelled. Anything the agent built before you cancelled stays in the project.';
    switch (run.status) {
      case 'queued':
        return 'Queued — waiting for a worker';
      case 'capturing':
        return 'Capturing the page…';
      case 'building':
        return run.currentPhase === 'agent_running'
          ? 'Rebuilding in your design system — the frame appears live'
          : 'Preparing the project…';
      case 'idle':
        return 'Done — open the project, or refine below.';
      case 'done':
        return 'Done.';
      case 'failed':
        return run.lastError ? `Failed: ${run.lastError}` : 'Failed';
      case 'cancel_requested':
        return 'Cancelling at the next turn…';
      default:
        return run.status;
    }
  })();
  const tone = cancelled ? 'secondary' : run.status === 'failed' ? 'error' : run.status === 'idle' ? 'accent' : 'secondary';

  return (
    <Card tone="quiet" paddingY={4} paddingX={5}>
      <Row justify="between" gap={3} wrap>
        <Text as="div" size="base" tone={tone}>
          {description}
        </Text>
        {run.projectId ? (
          <Button asChild variant="primary">
            <Link to="/w/$workspaceId/p/$projectId" params={{ workspaceId, projectId: run.projectId }}>
              Open project
            </Link>
          </Button>
        ) : null}
      </Row>
    </Card>
  );
}

function CancelButton({ runId, status }: { runId: Id<'runs'>; status: string }) {
  const cancel = useMutation(api.traceRuns.cancel);
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const isCancelRequested = status === 'cancel_requested';

  const handleClick = async () => {
    if (submitting || isCancelRequested) return;
    if (!window.confirm('Cancel this run? The agent stops at the next turn boundary. Anything already committed stays.')) return;
    setSubmitting(true);
    clearError();
    try {
      await cancel({ runId });
    } catch (err) {
      handleError(err, 'Cancel failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Row justify="end" gap={2}>
      {error ? (
        <Stack maxWidth={360}>
          <ErrorBanner error={error} onDismiss={clearError} compact />
        </Stack>
      ) : null}
      <Button variant="secondary" onClick={handleClick} disabled={submitting || isCancelRequested}>
        {isCancelRequested ? 'Cancelling…' : submitting ? 'Cancelling…' : 'Cancel run'}
      </Button>
    </Row>
  );
}

function TranscriptList({ turns }: { turns: Turn[] }) {
  const scrollRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length]);

  if (turns.length === 0) {
    return (
      <Stack padding={8}>
        <Text as="div" tone="secondary" align="center">
          Waiting for the agent to start…
        </Text>
      </Stack>
    );
  }
  return (
    <Card ref={scrollRef} tone="plain" padding={4} maxHeight="70vh">
      <Stack gap={2}>
        {turns.map((t) => (
          <TurnRow key={t._id} turn={t} />
        ))}
      </Stack>
    </Card>
  );
}

function TurnRow({ turn }: { turn: Turn }) {
  if (turn.kind === 'phase') {
    let parsed: { phase?: string } = {};
    try {
      parsed = JSON.parse(turn.content);
    } catch {
      parsed = {};
    }
    return (
      <Card tone="quiet" paddingY={2} paddingX={3}>
        <Stack gap={1}>
          <Eyebrow>phase</Eyebrow>
          <Text as="div" size="sm" weight="medium">{parsed.phase ?? '<unknown>'}</Text>
        </Stack>
      </Card>
    );
  }
  if (turn.kind === 'tool_use' || turn.kind === 'tool_result') {
    return (
      <Card tone="quiet" paddingY={2} paddingX={3}>
        <Disclosure summary={<Text mono>{turn.role}/{turn.kind}</Text>}>
          <CodeBlock wrap maxHeight={300}>
            {turn.content.length > 4000 ? `${turn.content.slice(0, 4000)}\n…(truncated)` : turn.content}
          </CodeBlock>
        </Disclosure>
      </Card>
    );
  }
  const body = (
    <Stack gap={1}>
      <Eyebrow>{turn.role}</Eyebrow>
      <Text as="div" size="base" preWrap>{turn.content}</Text>
    </Stack>
  );
  // Assistant turns sit directly on the transcript; the user's are set off in a quiet box.
  return turn.role === 'assistant' ? (
    <Stack paddingY={3} paddingX={4}>{body}</Stack>
  ) : (
    <Card tone="quiet" paddingY={3} paddingX={4}>{body}</Card>
  );
}

function RefinementInput({ runId }: { runId: Id<'runs'> }) {
  const submit = useMutation(api.traceRuns.submitRefinement);
  const followUp = useFollowUpWithAgent(runId, 'trace');
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    clearError();
    try {
      await followUp(() => submit({ runId, text: trimmed }));
      setText('');
    } catch (err) {
      handleError(err, 'Failed to submit refinement');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card as="form" tone="quiet" paddingY={4} paddingX={5} onSubmit={handleSubmit}>
      <Stack gap={3}>
        <Stack gap={2}>
          <Eyebrow>refine the frame</Eyebrow>
          <Text as="p" size="base" tone="secondary">
            Ask for tweaks — swap a section for a different DS component, fix the palette mapping, add a
            follow-up state. The agent edits the frame live and lands back here.
          </Text>
        </Stack>
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          placeholder='e.g. "Use the DS Card for each pricing tier and map the blue CTA to var(--color-primary)."'
          onPanel
          disabled={submitting}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              handleSubmit(e as unknown as React.FormEvent);
            }
          }}
        />
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
        <Row justify="end">
          <Button type="submit" variant="primary" disabled={!text.trim() || submitting}>
            {submitting ? 'Sending…' : 'Send refinement'}
          </Button>
        </Row>
      </Stack>
    </Card>
  );
}
