// The Figma import's vocabulary: how a run in flight is described, and how a
// failed one is described.
//
// The run row carries a single `currentPhase` string, written by
// `services/journey-worker/src/figmaImport/processRun.ts`. Those strings are
// worker-internal slugs — before this module existed the run route passed
// `run.currentPhase` straight into the status ribbon, so the page read
// `agent_running` and `fetching_file` at the user.
//
// PHASES CARRY DETAIL, via a documented `slug:detail` convention:
//
//     building_frame:3 of 12   →   "Rebuilding frame 3 of 12…"
//
// Split on the FIRST colon only, so a detail may itself contain one (a Figma
// frame is named by its designer and "Checkout: payment" is a normal name).
// The worker owns the phrasing of the detail; this module owns the sentence
// frame around it. That split is why the template interpolates `{detail}`
// rather than the worker sending a whole sentence — the copy stays here, with
// the rest of the app's copy.
//
// NOTE: `backend/activity.ts` keeps its own short status labels for the feed
// row. Backend functions can't import from `src/`, so that duplication is
// structural rather than an oversight — the same shape as `RUNNING_LABEL`
// there. Keep the two in step by hand.

/**
 * Phase slug → one plain sentence. `{detail}` is replaced by the part after the
 * first colon, when the phase carries one.
 *
 * A slug with no entry here degrades to "Working…" rather than leaking — silent,
 * but never wrong. If you add a phase in the worker, add it here too.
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
  // Retired: the build phase used to set this once and never update it, so a
  // 60-frame run showed one frozen string for its whole duration. Kept so rows
  // already in flight across a deploy still render a sentence.
  agent_running: 'Rebuilding frames in your design system…',
};

/**
 * Turn a raw `currentPhase` into a sentence. Returns null when there's nothing
 * useful to say, so the caller can pick its own fallback for the status it's in.
 */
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
  /** Verdict. Short enough to be a heading, specific enough to act on. */
  headline: string;
  /** One sentence of what that means, and where possible what to do. */
  detail: string;
};

/**
 * Which stage broke, from the run's terminal `currentPhase`. The failing phases
 * come from `figmaImport/processRun.ts`'s `fail()` call sites. Anything
 * unrecognised falls to the generic verdict rather than being guessed at — a
 * wrong stage is worse than an unnamed one.
 */
export function describeFigmaFailure(phase: string | null | undefined): FigmaFailure {
  switch (phase) {
    // The one failure the user can fix from inside the app, so it's the one
    // that names where to go.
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

/** Failure phases that happened during the survey, before any frame was picked. */
const SURVEY_FAILURES = new Set([
  'figma_not_connected',
  'node_not_found',
  'no_frames',
  'survey_failed',
  'fetching_file',
]);

/** Which ribbon step a failure belongs on, so the run reads as stopping where it stopped. */
export function whichFigmaPhaseFailed(
  currentPhase: string | null | undefined,
): 'survey' | 'build' {
  return currentPhase && SURVEY_FAILURES.has(currentPhase) ? 'survey' : 'build';
}
