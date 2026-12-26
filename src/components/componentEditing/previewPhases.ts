// Preview build copy, split by surface:
// - `describePreviewState` (card): describes the preview artifact itself;
//   failed builds belong to the run page / Activity feed, not the card.
// - `describePreviewFailure` (run page): explains which stage failed
//   (`verify_failed` = repo typecheck/lint; `preview_build_*` = bundle compile).
// `PHASE_LABEL` is shared by both surfaces.

/** Phase → one plain sentence. The row's own phase strings are worker-internal. */
export const PHASE_LABEL: Record<string, string> = {
  connecting_folder: 'Reading your repository from your computer…',
  cloning_repo: 'Cloning the repository…',
  reading_project: 'Reading your edited components…',
  generating: 'Applying your edits to the real source…',
  verifying: "Running the repository's own typecheck and lint…",
  building_preview: 'Building the preview bundle…',
  preview_built: 'Preview built.',
  no_changes: 'No changes were needed.',
};

export type PreviewFailure = {
  /** Verdict. Short enough to be a heading, specific enough to act on. */
  headline: string;
  /** One sentence of what that means. */
  detail: string;
};

/**
 * Which stage broke, from the run's terminal `currentPhase`.
 *
 * The failing phases come from
 * `services/journey-worker/src/preview/processRun.ts` (`verify_failed`,
 * `no_tree`) and `export/previewBuild.ts` (the `preview_build_*` family).
 * Anything unrecognised falls to the generic verdict rather than being guessed
 * at, since a wrong stage misleads more than an unnamed one.
 */
export function describePreviewFailure(phase: string | null | undefined): PreviewFailure {
  switch (phase) {
    case 'verify_failed':
      return {
        headline: "The change did not pass your repo's checks",
        detail:
          "Your edits could not be expressed in a way that passes the repository's own typecheck and lint.",
      };
    case 'preview_build_failed':
    case 'preview_build_timeout':
    case 'preview_build_no_status':
    case 'preview_build_binary_missing':
      return {
        headline: "It passed your repo's checks, but wouldn't build",
        detail:
          'The change was written cleanly and the repository accepted it, then the design-system bundle failed to compile.',
      };
    case 'connecting_folder':
      return {
        headline: "Could not reach the folder on your computer",
        detail:
          'Statecraft was not running on the computer that has the repository while the build was waiting for it.',
      };
    default:
      return {
        headline: "The build did not finish",
        detail: 'It stopped before it produced anything.',
      };
  }
}

// -----------------------------------------------------------------------------
// The Preview card's state
// -----------------------------------------------------------------------------

export type PreviewCardTone = 'neutral' | 'success' | 'accent';

export type PreviewCardState = {
  tone: PreviewCardTone;
  title: string;
  /** Mono meta to the right of the title, in this page's usual dialect. */
  meta: string | null;
  body: string;
  /** A second, quieter line: context rather than a verdict. */
  quietNote: string | null;
  link: { label: string; runId: string } | null;
  primary:
    | { label: string; action: 'build'; emphasis: 'primary' | 'secondary' }
    | { label: string; action: 'watch'; runId: string };
  showDiscard: boolean;
};

/**
 * Derives the Preview card's footer state across five cases: building, ready,
 * ready with edits waiting, nothing to apply, or never built.
 *
 * Failed builds are excluded (they produce no preview artifact and are shown in
 * the Activity feed / run page); `no changes` stays so a completed no-op run is
 * visible. Pure: caller formats `builtAgo`.
 */
export function describePreviewState(input: {
  activeRun: { runId: string; currentPhase: string | null } | null;
  preview: { runId: string; coveredComponents: string[] } | null;
  lastNoChange: { runId: string } | null;
  /** Pending-edit component names the built preview does NOT contain. */
  waiting: string[];
  totalEdits: number;
  designSystemName: string;
  /** e.g. "6m ago", or null when nothing is built. */
  builtAgo: string | null;
}): PreviewCardState {
  const { activeRun, preview, lastNoChange, waiting, totalEdits, designSystemName, builtAgo } =
    input;

  // Mid-build there is exactly one thing to do, and it isn't a disabled button
  // where the action used to be.
  if (activeRun) {
    return {
      tone: 'neutral',
      title: 'Building the preview…',
      meta: null,
      body: (activeRun.currentPhase && PHASE_LABEL[activeRun.currentPhase]) || 'Working…',
      quietNote: null,
      link: null,
      primary: { label: 'Watch the build', action: 'watch', runId: activeRun.runId },
      showDiscard: false,
    };
  }

  if (preview) {
    const covered = preview.coveredComponents;
    const somethingWaiting = waiting.length > 0;
    return {
      tone: 'success',
      title: 'Preview ready',
      meta: builtAgo ? `built ${builtAgo}` : null,
      body: somethingWaiting
        ? `Covers ${formatList(covered)}. ${formatList(waiting)} ${
            waiting.length === 1 ? "is not" : "are not"
          } in it yet — rebuild to include ${waiting.length === 1 ? 'it' : 'them'}.`
        : `Covers all ${totalEdits} pending edit${totalEdits === 1 ? '' : 's'}.`,
      quietNote: somethingWaiting
        ? `Open any project using ${designSystemName} and switch to Preview to see what's in it.`
        : `Open any project using ${designSystemName} and switch to Preview to see these changes everywhere they land. It's a snapshot of the edits as they were when it was built.`,
      link: null,
      primary: {
        label: 'Rebuild preview',
        action: 'build',
        // Promoted only when rebuilding would change what's previewable.
        // Otherwise it's a paid no-op and shouldn't be the loudest thing here.
        emphasis: somethingWaiting ? 'primary' : 'secondary',
      },
      showDiscard: true,
    };
  }

  if (lastNoChange) {
    return {
      tone: 'accent',
      title: 'Nothing to apply',
      meta: null,
      body: 'The last build found nothing to apply — these components already match the real source.',
      quietNote: null,
      link: { label: 'See what was compared', runId: lastNoChange.runId },
      primary: { label: 'Build preview', action: 'build', emphasis: 'primary' },
      showDiscard: false,
    };
  }

  return {
    tone: 'neutral',
    title: 'Preview',
    meta: `${totalEdits} component${totalEdits === 1 ? '' : 's'} waiting`,
    body: 'See these changes in every project that uses this design system, rather than one component at a time.',
    quietNote:
      "It applies your edits to a real copy of the repo and runs the repo's own typecheck and lint — so it costs an agent run, and it does not rebuild on its own.",
    link: null,
    primary: { label: 'Build preview', action: 'build', emphasis: 'primary' },
    showDiscard: false,
  };
}

/** "Badge", "Badge and Button", "Badge, Button and Card". */
export function formatList(names: string[]): string {
  if (names.length === 0) return 'nothing';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
