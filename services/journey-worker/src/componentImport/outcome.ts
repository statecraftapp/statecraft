// How a component import run ends once its agent stops. Pure, so it can be
// tested without a worker.

export type ComponentImportOutcome =
  | { kind: 'idle'; phase: 'inlined' | 'cancelled' }
  | { kind: 'failed'; phase: 'no_frame'; message: string };

/**
 * A component import succeeds only when the agent changed the project's
 * frames. An agent that ends without committing a frame leaves the project as
 * it was, so the run fails with "Nothing was built" and the agent's own reason
 * when it gave one.
 *
 * `statesBefore` and `statesAfter` are the project's states as JSON text,
 * before and after the agent ran.
 */
export function componentImportOutcome(args: {
  cancelled: boolean;
  componentName: string;
  statesBefore: string;
  statesAfter: string;
  agentSummary?: string | null;
}): ComponentImportOutcome {
  if (args.cancelled) return { kind: 'idle', phase: 'cancelled' };
  if (args.statesBefore !== args.statesAfter) return { kind: 'idle', phase: 'inlined' };
  const said = args.agentSummary?.trim();
  return {
    kind: 'failed',
    phase: 'no_frame',
    message: [
      `Nothing was built. The agent did not commit a frame, so ${args.componentName} has not changed.`,
      said ? `The agent said: "${said.slice(0, 500)}"` : '',
      'Start the import again.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}
