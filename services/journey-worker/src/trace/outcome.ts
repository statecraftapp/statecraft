// How a trace run ends once its agent stops. Pure, so it can be tested
// without a worker.

export type TraceOutcome =
  | { kind: 'idle'; phase: 'agent_complete' | 'cancelled' }
  | { kind: 'failed'; phase: 'no_frame'; message: string };

/**
 * A trace run succeeds only when the agent changed the project's frames.
 * An agent that ends without committing anything leaves the project as it
 * was, so the run fails and says so, with the agent's own reason when it
 * gave one.
 *
 * `statesBefore` and `statesAfter` are the project's states as JSON text,
 * before and after the agent ran.
 */
export function traceOutcome(args: {
  cancelled: boolean;
  statesBefore: string;
  statesAfter: string;
  agentSummary?: string | null;
}): TraceOutcome {
  if (args.cancelled) return { kind: 'idle', phase: 'cancelled' };
  if (args.statesBefore !== args.statesAfter) return { kind: 'idle', phase: 'agent_complete' };
  const said = args.agentSummary?.trim();
  return {
    kind: 'failed',
    phase: 'no_frame',
    message: [
      'The agent did not build a frame, so the project has not changed.',
      said ? `The agent said: "${said.slice(0, 500)}"` : '',
      'Start the trace again.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}
