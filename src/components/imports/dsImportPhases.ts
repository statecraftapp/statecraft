import type { RunOf } from '../../../backend/lib/runs';
import type { ImportPhase, ImportPhaseState } from '../../ui';
import { firstLine, type RunStatus } from './runStatus';
import { canPublishDsImportRun } from '../../../backend/lib/dsImportPublish';

/**
 * Which phase a design-system import is in, as the shared `RunCard`
 * wants it.
 *
 * Lifted out of `DesignSystemImportRoute` when the first-use flow grew a second
 * ribbon: a component importing from a route module is backwards, and a second
 * copy of this derivation would drift the first time a phase was renamed. Two
 * screens, one answer.
 */
type Run = RunOf<'dsImport'>;

type DsPhaseKey = 'analyze' | 'build' | 'review' | 'publish' | 'done';

/**
 * Exported so the first-use flow's Building screen renders the same ribbon as
 * this page rather than deriving its own. Two derivations of "which phase is a
 * DS import in" would drift the first time a phase name changed.
 */
export function phasesForDsRun(run: Run): {
  phases: ImportPhase[];
  description: string;
  descriptionTone: 'neutral' | 'error' | 'success';
  isLive: boolean;
  elapsedSinceMs?: number;
  /**
   * The run card's status line. Lead is the step in hand (or Failed / Done),
   * text is the description. Derived from the run, never from `isLive`.
   */
  status: RunStatus;
} {
  const order: DsPhaseKey[] = ['analyze', 'build', 'review', 'publish', 'done'];
  const labels: Record<DsPhaseKey, string> = {
    analyze: 'Analyze',
    build: 'Build',
    review: 'Review',
    publish: 'Publish',
    done: 'Done',
  };

  let currentKey: DsPhaseKey;
  let description: string;
  let descriptionTone: 'neutral' | 'error' | 'success' = 'neutral';
  let isLive = false;
  let elapsedSinceMs: number | undefined;
  let failedKey: DsPhaseKey | undefined;
  let sublabel: string | undefined;
  // The step is waiting on the person: Publish, or a cancelled run to refine.
  let awaitingUser = false;
  let tone: RunStatus['tone'] = 'neutral';
  // Set where the status text differs from the ribbon description.
  let statusText: string | undefined;

  // The user's own coding agent carries out this run on their computer
  // (`backend/agentRuns.ts`). Its phases are its own.
  const agent = run.codingAgent?.name;

  if (run.status === 'queued') {
    currentKey = 'analyze';
    description = 'Queued — waiting for a worker';
    isLive = true;
  } else if (agent && run.status === 'analyzing') {
    isLive = true;
    switch (run.currentPhase) {
      case 'agent_check_passed':
        currentKey = 'build';
        description = `The check passed on your computer. ${agent} is finishing up`;
        break;
      case 'agent_check_failed':
        currentKey = 'build';
        description = `The check failed on your computer. ${agent} is fixing it`;
        break;
      case 'refinement_queued':
        currentKey = 'review';
        description = `Waiting for ${agent} to pick up your changes`;
        break;
      case 'agent_refining':
        currentKey = 'build';
        description = `${agent} is making your changes`;
        break;
      default:
        currentKey = 'analyze';
        description = `${agent} is reading the code`;
    }
    elapsedSinceMs = run.updatedAt;
  } else if (agent && run.status === 'publishing') {
    currentKey = 'publish';
    isLive = true;
    description =
      run.currentPhase === 'agent_publishing'
        ? `${agent} is building the design system on your computer and uploading it`
        : `Waiting for ${agent} to publish from your computer`;
    elapsedSinceMs = run.updatedAt;
  } else if (run.status === 'analyzing') {
    currentKey = 'analyze';
    isLive = true;
    description = (() => {
      switch (run.currentPhase) {
        case 'worker_claimed':
          return 'Worker claimed — preparing';
        case 'cloning_repo':
          return 'Cloning repository';
        case 'connecting_folder':
          return 'Reading your folder';
        case 'agent_running':
          return 'Agent analysing the repo';
        case 'refining':
          return 'Agent applying your refinement';
        default:
          return 'Analysing…';
      }
    })();
  } else if (run.status === 'building') {
    currentKey = 'build';
    isLive = true;
    description = run.currentPhase?.startsWith('try_build')
      ? `Building bundle (${run.currentPhase}) · install + bundle can take 2–5 min on a fresh container`
      : 'Building bundle (real toolchain) · install + bundle can take 2–5 min on a fresh container';
    elapsedSinceMs = run.updatedAt;
  } else if (run.status === 'idle') {
    if (run.currentPhase === 'awaiting_publish_confirmation') {
      // The agent's done and the next move is the user's: make Publish the
      // current step so its in-track button reads as "your turn".
      currentKey = 'publish';
      description = 'Agent ready — review the config, then publish';
      awaitingUser = true;
      tone = 'turn';
    } else if (run.currentPhase === 'cancelled') {
      currentKey = 'review';
      description = 'Cancelled — refine to retry';
      awaitingUser = true;
      tone = 'turn';
    } else if (run.currentPhase === 'render_check_failed') {
      // Built but nothing renders — staged nothing on purpose. Mark the
      // review phase failed so the stepper doesn't read as "ready to publish".
      currentKey = 'review';
      failedKey = 'review';
      description = "This design system does not render — refine to retry";
      descriptionTone = 'error';
    } else if (canPublishDsImportRun(run)) {
      currentKey = 'publish';
      description = 'Ready — review the config, then publish';
      awaitingUser = true;
      tone = 'turn';
    } else {
      // Idle with nothing staged. Workers before the give-up path (July 2026)
      // parked a run that never reached a publishable build as idle /
      // `agent_complete`; today's worker fails it as `build_stuck`. Read it the
      // same way, or the ribbon claims "ready to publish" with no Publish button.
      currentKey = 'build';
      failedKey = 'build';
      description =
        'The agent stopped before it reached a publishable design system. Start a new import to try again.';
      descriptionTone = 'error';
    }
  } else if (run.status === 'publishing') {
    currentKey = 'publish';
    isLive = true;
    description =
      run.repoSource.kind === 'folder'
        ? 'Publishing design system — re-reading your folder, installing deps, building the bundle, and uploading. Keep Statecraft running on the computer that has the folder. Can take 5–20 min for large projects.'
        : 'Publishing design system — cloning repo, installing deps, building bundle, and uploading. Can take 5–20 min for large monorepos.';
    elapsedSinceMs = run.updatedAt;
  } else if (run.status === 'done') {
    currentKey = 'done';
    description = 'Done — design system published';
    descriptionTone = 'success';
    statusText = 'Design system published';
  } else if (run.status === 'failed') {
    failedKey = whichPhaseFailedDs(run);
    currentKey = failedKey;
    // lastError can be a multi-line paragraph (the agent's give-up explanation);
    // the stepper only has room for a line, and the full text shows in the error
    // banner below. Take the first non-empty line, capped.
    const first = firstLine(run.lastError);
    description = first ? `Failed: ${first}` : 'Failed';
    descriptionTone = 'error';
    statusText = first;
  } else if (run.status === 'cancel_requested') {
    failedKey = undefined;
    currentKey = whichPhaseInFlightDs(run);
    description = 'Cancel requested';
    sublabel = 'cancelling';
  } else {
    currentKey = 'analyze';
    description = run.status;
  }

  if (isLive) tone = 'live';
  else if (descriptionTone === 'error') tone = 'error';
  else if (descriptionTone === 'success') tone = 'success';

  const currentIdx = order.indexOf(currentKey);
  const phases: ImportPhase[] = order.map((key, idx) => {
    let state: ImportPhaseState;
    if (failedKey && key === failedKey) state = 'failed';
    else if (idx < currentIdx) state = 'done';
    else if (idx === currentIdx) state = currentKey === 'done' ? 'done' : 'current';
    else state = 'pending';
    return {
      key,
      label: labels[key],
      state,
      sublabel: idx === currentIdx ? sublabel : undefined,
      awaitingUser: idx === currentIdx && awaitingUser ? true : undefined,
    };
  });

  // The lead is the ribbon's bold word: Failed, the step in hand, or Done.
  const lead =
    descriptionTone === 'error' ? 'Failed' : currentKey === 'done' ? 'Done' : labels[currentKey];
  // Build⇄Review retries used to ride the ribbon as a badge and a loop count.
  const attempts = run.buildAttempts?.length ?? 0;
  const baseText = statusText ?? description;
  const text =
    attempts > 1 && (currentKey === 'build' || currentKey === 'review')
      ? `${baseText} · ${attempts} attempts`
      : baseText;
  const status: RunStatus = { tone, lead: `${lead}.`, text };

  return { phases, description, descriptionTone, isLive, elapsedSinceMs, status };
}

function whichPhaseFailedDs(run: Run): DsPhaseKey {
  if (run.currentPhase === 'publish_failed') return 'publish';
  if (run.currentPhase === 'build_stuck') return 'build';
  if (run.currentPhase?.startsWith('try_build')) return 'build';
  if (run.currentPhase === 'awaiting_publish_confirmation') return 'publish';
  if (run.generatedManifest && !run.finalDesignSystemId) return 'publish';
  if (run.proposedConfig && Object.keys(run.proposedConfig).length > 0) return 'review';
  return 'analyze';
}

function whichPhaseInFlightDs(run: Run): DsPhaseKey {
  if (run.status === 'building') return 'build';
  if (run.status === 'publishing') return 'publish';
  if (run.status === 'idle') return 'review';
  return 'analyze';
}
