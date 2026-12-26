// Maps worker `currentPhase` slugs (written by
// `services/journey-worker/src/figmaImport/processRun.ts`) to user-facing
// status and failure copy.
//
// Phases may carry a `slug:detail` suffix (e.g. `building_frame:3 of 12`).
// Split on the first colon only so frame names containing colons survive.
//
// `backend/activity.ts` keeps its own short status labels because backend
// functions cannot import from `src/`; keep both lists in sync.

/**
 * Phase slug to display template. `{detail}` is replaced with the text after
 * the first colon when present. Unknown slugs return null so callers can fall
 * back to a generic status.
 */
export const PHASE_LABEL: Record<string, string> = {
  // Survey (first worker invocation)
  fetching_file: 'Reading the Figma file…',
  frames_enumerated: 'Found {detail}.',
  awaiting_pick: 'Choose which frames to import.',
  // Build (second invocation, after the user picks)
  preparing_build: 'Preparing to rebuild your frames…',
  building_frame: 'Rebuilding frame {detail}…',
  frame_committed: 'Committed {detail}.',
  frame_skipped: 'Skipped {detail}.',
  // Terminal
  done: 'Imported.',
  no_frames_picked: 'No frames were selected, so nothing was built.',
  cancelled: 'Cancelled — {detail}.',
  // Legacy slug kept so in-flight runs across deploys still render a label.
  agent_running: 'Rebuilding frames in your design system…',
};

/** Format a raw `currentPhase` string, or return null if unrecognised. */
export function describeFigmaPhase(phase: string | null | undefined): string | null {
  if (!phase) return null;
  const sep = phase.indexOf(':');
  const slug = sep === -1 ? phase : phase.slice(0, sep);
  const detail = sep === -1 ? '' : phase.slice(sep + 1);
  const template = PHASE_LABEL[slug];
  if (!template) return null;
  return template.replace('{detail}', detail);
}

export type FigmaFailure = {
  headline: string;
  detail: string;
};

/** Map a terminal failure `currentPhase` (from `figmaImport/processRun.ts`) to heading/detail copy. */
export function describeFigmaFailure(phase: string | null | undefined): FigmaFailure {
  switch (phase) {
    case 'figma_not_connected':
      return {
        headline: 'Your Figma account isn’t connected',
        detail:
          'Reconnect Figma under Account → Integrations, then start the import again.',
      };
    case 'node_not_found':
      return {
        headline: "That link points at something we could not find",
        detail:
          'The frame or page in the URL no longer exists, or your Figma account cannot see it.',
      };
    case 'no_frames':
      return {
        headline: 'No frames to import',
        detail:
          'That file or selection has no top-level frames. Point at a page or file that contains some.',
      };
    case 'survey_failed':
      return {
        headline: "We could not read the Figma file",
        detail: 'The file could not be fetched. It may be private, moved, or too large.',
      };
    case 'build_failed':
      return {
        headline: 'The rebuild stopped partway',
        detail:
          'Some frames may already be on the canvas. Open the project to see what landed.',
      };
    default:
      return {
        headline: 'The import failed',
        detail: 'The run stopped before it finished.',
      };
  }
}

/** Failure phases that occur during survey, before frame selection. */
const SURVEY_FAILURES = new Set([
  'figma_not_connected',
  'node_not_found',
  'no_frames',
  'survey_failed',
  'fetching_file',
]);

/** Returns which stepper phase a failure belongs to. */
export function whichFigmaPhaseFailed(
  currentPhase: string | null | undefined,
): 'survey' | 'build' {
  return currentPhase && SURVEY_FAILURES.has(currentPhase) ? 'survey' : 'build';
}
