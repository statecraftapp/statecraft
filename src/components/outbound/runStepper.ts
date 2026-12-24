import type { ImportPhase, ImportPhaseState } from '../../ui';
import type { RunStatus } from '../imports/runStatus';

// Map an ordered phase list + the current phase key to run-card phases.
// Shared by every page on OutboundRunView (export, proposal, Figma import,
// component import, preview build), which each supply their own status→key
// mapping. The last key is treated as the terminal "ready" step (rendered done
// when reached).
export function buildRunPhases(args: {
  order: string[];
  labels: Record<string, string>;
  currentKey: string;
  failed: boolean;
  sublabel?: string;
  /**
   * The current step waits on the person, not the agent (Figma's frame pick).
   * Set from the run's status, never inferred from the label.
   */
  awaitingUser?: boolean;
  /**
   * The user cancelled the run. The step it stopped at shows "Cancelled"
   * rather than "failed", because nothing went wrong.
   */
  cancelled?: boolean;
}): ImportPhase[] {
  const { order, labels, currentKey, failed, sublabel, awaitingUser, cancelled } = args;
  const currentIdx = order.indexOf(currentKey);
  const lastKey = order[order.length - 1];
  return order.map((key, idx) => {
    let state: ImportPhaseState;
    if (cancelled && idx === currentIdx) state = 'skipped';
    else if (failed && idx === currentIdx) state = 'failed';
    else if (currentIdx < 0) state = 'pending';
    else if (idx < currentIdx) state = 'done';
    else if (idx === currentIdx) state = currentKey === lastKey ? 'done' : 'current';
    else state = 'pending';
    return {
      key,
      label: labels[key] ?? key,
      state,
      sublabel: idx === currentIdx ? (cancelled ? 'Cancelled' : sublabel) : undefined,
      awaitingUser: idx === currentIdx && awaitingUser && state === 'current' ? true : undefined,
    };
  });
}

/**
 * The run card's status line for a run in flight or at rest, from its phases.
 * The lead is the step in hand ("Write code."), or "Failed."; the tone follows
 * the run's data. Pages replace it with their own result line where the run
 * produced something (a pull request, a preview).
 */
export function runStatusFromPhases(args: {
  phases: ImportPhase[];
  isLive: boolean;
  failed: boolean;
  succeeded?: boolean;
  text?: string;
}): RunStatus {
  const { phases, isLive, failed, succeeded, text } = args;
  const inHand =
    phases.find((p) => p.state === 'failed') ??
    phases.find((p) => p.state === 'current') ??
    [...phases].reverse().find((p) => p.state === 'done');
  const awaitingUser = phases.some((p) => p.awaitingUser);
  const tone: RunStatus['tone'] = isLive
    ? 'live'
    : failed
      ? 'error'
      : succeeded
        ? 'success'
        : awaitingUser
          ? 'turn'
          : 'neutral';
  const lead = failed ? 'Failed.' : `${inHand?.label ?? 'Working'}.`;
  return { tone, lead, text };
}
