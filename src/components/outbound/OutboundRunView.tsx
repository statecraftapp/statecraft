import { useState, type ReactNode } from 'react';
import type { ImportPhase } from '../../ui';
import type { RunStatus } from '../imports/runStatus';
import { RunActivity } from '../runs/RunActivity';
import { RunErrorNotice } from '../runs/RunErrorNotice';
import { Button, Card, Composer, Notice, RunCard, Stack, Text, type RunFact } from '../../ui';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';

// The run page shared by the export (#186), proposal (#208), Figma import,
// component import and preview build routes. They share one shape (run card,
// result in its footer, cancel while active, activity log, refinement once
// idle) and differ only in copy and in which Backend mutations fire, so those
// are passed in. The pages that are not on this component (design-system
// import, journey import) are built from the same pieces by hand.

export interface OutboundTurn {
  _id: string;
  _creationTime?: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  kind: 'message' | 'tool_use' | 'tool_result' | 'phase';
  content: string;
}

export function OutboundRunView(props: {
  /** The tile before the title: `RepoMark` for a repo run, a tint tile otherwise. */
  mark: ReactNode;
  title: ReactNode;
  facts?: RunFact[];
  summary?: ReactNode;
  /** Omit for a run with no steps. */
  phases?: ImportPhase[];
  /** The card's footer line. Build it with `runStatusFromPhases`, then fold the result in. */
  cardStatus: RunStatus;
  /** Buttons at the end of the card's footer: the result's next step. */
  actions?: ReactNode;
  isLive: boolean;
  updatedAt: number;
  /** The run's `createdAt`, for the activity log's clock. */
  startedAt: number;
  /** The run row's status. Decides whether Cancel shows. */
  status: string;
  /**
   * The full error, when the status line could not hold it (see
   * `errorBeyondStatus`). Shown only once the run has stopped.
   */
  errorDetail?: string;
  errorHint?: ReactNode;
  /** Creation-time "Context for the agent" from the Handoff modal, if any. */
  brief?: string;
  /** Absent on run tables that have no live-intervention queue (preview builds). */
  queuedUserPrompts?: Array<{ id: string; text: string; consumedAt?: number }>;
  turns: OutboundTurn[];
  onCancel: () => Promise<void>;
  refine?: { enabled: boolean; placeholder: string; label: string; onSubmit: (text: string) => Promise<void> };
  /**
   * Run-family-specific content directly under the card: the Figma frame
   * picker, the files a local write produced, a "watch on the canvas" notice.
   */
  afterStepper?: ReactNode;
}) {
  const isTerminal = props.status === 'idle' || props.status === 'done' || props.status === 'failed';
  // Active = "not finished". This was a hardcoded nine-status allow-list that
  // every new run family had to be hand-added to — and exportRuns' retired
  // `building_preview` never was, so those rows showed no cancel button.
  // Terminal is the small, stable set; everything else is in flight.
  const isActive = !isTerminal;
  const pending = (props.queuedUserPrompts ?? []).filter((p) => p.consumedAt === undefined);

  return (
    <Stack align="center">
      <Stack gap={7} width="100%" maxWidth={1040}>
        <RunCard
          mark={props.mark}
          title={props.title}
          facts={props.facts}
          summary={props.summary}
          cancel={isActive ? <CancelButton status={props.status} onCancel={props.onCancel} /> : undefined}
          phases={props.phases}
          isLive={props.isLive}
          elapsedSinceMs={props.isLive ? props.updatedAt : undefined}
          status={props.cardStatus}
          actions={props.actions}
        />

        {isTerminal && props.errorDetail ? (
          <RunErrorNotice message={props.errorDetail} hint={props.errorHint} />
        ) : null}

        {props.afterStepper}

        {isActive && pending.length > 0 ? (
          <Notice tone="accent" icon="clock" title={`Queued for next turn (${pending.length}).`}>
            <Stack gap={1.5} paddingTop={2}>
              {pending.map((p) => (
                <Text key={p.id} as="div" size="base" preWrap>
                  {p.text}
                </Text>
              ))}
            </Stack>
          </Notice>
        ) : null}

        {props.brief ? (
          <Card as="section" tone="raised" title="Your brief" padding={4} paddingX={5}>
            <Text as="div" size="base" preWrap>
              {props.brief}
            </Text>
          </Card>
        ) : null}

        {props.refine && props.refine.enabled ? (
          <RefinementInput
            label={props.refine.label}
            placeholder={props.refine.placeholder}
            onSubmit={props.refine.onSubmit}
          />
        ) : null}

        <RunActivity
          turns={props.turns}
          isLive={props.isLive}
          startedAt={props.startedAt}
          failed={props.status === 'failed'}
        />
      </Stack>
    </Stack>
  );
}

function CancelButton({ status, onCancel }: { status: string; onCancel: () => Promise<void> }) {
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const isCancelRequested = status === 'cancel_requested';
  const handleClick = async () => {
    if (submitting || isCancelRequested) return;
    if (!window.confirm('Cancel this run? The agent stops at the next turn boundary.')) return;
    setSubmitting(true);
    clearError();
    try {
      await onCancel();
    } catch (err) {
      handleError(err, 'Cancel failed');
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <Stack align="end" gap={1.5}>
      <Button size="sm" onClick={handleClick} disabled={submitting || isCancelRequested}>
        {isCancelRequested ? 'Cancelling at next turn…' : submitting ? 'Cancelling…' : 'Cancel run'}
      </Button>
      {error ? (
        <Stack maxWidth={360}>
          <ErrorBanner error={error} onDismiss={clearError} compact />
        </Stack>
      ) : null}
    </Stack>
  );
}

function RefinementInput({
  label,
  placeholder,
  onSubmit,
}: {
  label: string;
  placeholder: string;
  onSubmit: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    clearError();
    try {
      await onSubmit(trimmed);
      setText('');
    } catch (err) {
      handleError(err, 'Failed to submit');
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <Card as="section" tone="raised" title={label} meta={submitting ? 'Sending…' : undefined}>
      <Composer
        inset
        label={label}
        value={text}
        onChange={setText}
        onSubmit={() => {
          void handleSubmit();
        }}
        submitting={submitting}
        disabled={submitting}
        error={error ? `${error.title}: ${error.message}` : null}
        placeholder={placeholder}
      />
    </Card>
  );
}
