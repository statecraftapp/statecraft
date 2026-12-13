// How a component import run ends once its agent stops. Pure, so it can be
// tested without a worker.

export type ComponentImportOutcome =
  | { kind: 'idle'; phase: 'inlined' | 'cancelled' }
  | { kind: 'failed'; phase: 'no_frame' | 'render_failed'; message: string };

/** What the render check found, for the outcome. */
export interface RenderCheckSummary {
  /** Frames the check rendered. */
  checked: number;
  /** Frames that threw. */
  failed: number;
  /** The first failing frame's name and error. */
  first?: { name: string; message: string };
}

/**
 * A component import succeeds only when the agent changed the project's
 * frames. An agent that ends without committing a frame leaves the project as
 * it was, so the run fails with "Nothing was built" and the agent's own reason
 * when it gave one.
 *
 * A run whose frames all fail the render check fails too. The canvas would
 * show an error in place of each frame, so the run is not ready to edit.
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
  render?: RenderCheckSummary | null;
}): ComponentImportOutcome {
  if (args.cancelled) return { kind: 'idle', phase: 'cancelled' };
  const render = args.render;
  if (args.statesBefore !== args.statesAfter && render && render.checked > 0 && render.failed === render.checked) {
    const count = render.checked === 1 ? 'the only frame' : `all ${render.checked} frames`;
    return {
      kind: 'failed',
      phase: 'render_failed',
      message: [
        `The frames did not render. The render check failed on ${count} of ${args.componentName}.`,
        render.first ? `"${render.first.name}" failed with: ${render.first.message.slice(0, 500)}` : '',
        'Open the component to see the errors, or edit it again.',
      ]
        .filter(Boolean)
        .join(' '),
    };
  }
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
