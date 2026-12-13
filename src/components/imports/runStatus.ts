// Shared by the design-system and journey import run pages.

import type { RunStatusTone } from '../../ui';

/** The run card's footer line: a bold lead and the sentence after it. */
export type RunStatus = { tone: RunStatusTone; lead: string; text?: string };

/** The first non-empty line of a long error, capped for a one-line status. */
export function firstLine(text: string | undefined, cap = 160): string | undefined {
  const line = text
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

/**
 * The reason without a closing "Start the run again…" sentence. The coding
 * agent's stop messages end with one, but a component page starts a run
 * differently, so it gives its own next step.
 */
function withoutRestartStep(reason: string): string {
  return reason.replace(/\s*Start the run again\b[^.]*\.?\s*$/, '').trim();
}

/**
 * The status of a component edit that failed after its project was made.
 * With frames, it says some were built. With none, it says nothing was
 * built, gives the reason and one next step. When the coding agent stopped
 * (`agentStopped`), the next step is a new run. Otherwise the problem needs
 * fixing first. When every frame failed the render check (`renderFailed`),
 * it says the frames did not render.
 */
export function failedBuildStatus(args: {
  frameCount: number;
  lastError: string | undefined;
  componentName: string;
  agentStopped?: boolean;
  renderFailed?: boolean;
}): RunStatus {
  if (args.renderFailed) {
    const built =
      args.frameCount > 0
        ? `${args.frameCount} ${args.frameCount === 1 ? 'frame was' : 'frames were'} built`
        : 'The frames were built';
    return {
      tone: 'error',
      lead: 'The frames did not render.',
      text: `${built}, but each one failed the render check. Open the component to see the errors, or edit ${args.componentName} again.`,
    };
  }
  if (args.frameCount > 0) {
    return {
      tone: 'error',
      lead: 'Partly built.',
      text: `${args.frameCount} ${args.frameCount === 1 ? 'frame was' : 'frames were'} built before the run stopped. Open it to see them.`,
    };
  }
  const fullLine = firstLine(args.lastError, Infinity);
  const reason = firstLine(fullLine && withoutRestartStep(fullLine)) ?? 'The run stopped before it built any frames.';
  const next = args.agentStopped
    ? `Edit ${args.componentName} again to start a new run.`
    : `Fix the problem, then edit ${args.componentName} again.`;
  return { tone: 'error', lead: 'Nothing was built.', text: `${reason} ${next}` };
}

/**
 * The lines of an error after its first one, or undefined when it has only
 * one. For a status that already shows the whole first line, such as
 * "Nothing was built." with its reason, so the page does not show it twice.
 */
export function errorAfterFirstLine(lastError: string | undefined): string | undefined {
  const lines = lastError?.split('\n') ?? [];
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return undefined;
  const rest = lines.slice(first + 1).join('\n').trim();
  return rest || undefined;
}

/**
 * The error's full text when the status line could not hold all of it, else
 * undefined. Pass the status text the card shows.
 */
export function errorBeyondStatus(lastError: string | undefined, statusText?: string): string | undefined {
  if (!lastError) return undefined;
  const full = lastError.trim();
  if (statusText !== undefined && statusText.trim() === full) return undefined;
  if (statusText === undefined && firstLine(lastError) === full) return undefined;
  return lastError;
}
