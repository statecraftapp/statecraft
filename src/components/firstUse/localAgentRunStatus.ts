// The steps and the status line a coding-agent run shows. Pure, so it can be
// tested without rendering.

import type {
  LocalAgentPhase,
  LocalAgentRunSnapshot,
  LocalAgentTaskKind,
} from '../../lib/desktopTypes';
import type { ImportPhase, RunCardProps } from '../../ui';

export function phaseOrderFor(
  taskKind?: LocalAgentTaskKind,
  fetchesRepo = false,
): Array<{ key: LocalAgentPhase; label: string }> {
  const fetch = fetchesRepo ? [{ key: 'fetch' as const, label: 'Fetch repo' }] : [];
  switch (taskKind) {
    case 'journey_import':
      return [
        { key: 'survey', label: 'Survey flow' },
        { key: 'manifest', label: 'Create project' },
        { key: 'check', label: 'Author states' },
        { key: 'publish', label: 'Ready' },
      ];
    case 'handoff_plan':
      return [
        { key: 'survey', label: 'Read design' },
        { key: 'manifest', label: 'Survey codebase' },
        { key: 'check', label: 'Draft plan' },
        { key: 'publish', label: 'Plan ready' },
      ];
    case 'handoff_code':
      return [
        { key: 'survey', label: 'Read design' },
        { key: 'manifest', label: 'Implement code' },
        { key: 'check', label: 'Verify build' },
        { key: 'publish', label: 'Applied' },
      ];
    case 'component_edits':
      return [
        { key: 'survey', label: 'Read edits' },
        { key: 'manifest', label: 'Update source' },
        { key: 'check', label: 'Check bundle' },
        { key: 'publish', label: 'Publish' },
      ];
    default:
      return [
        ...fetch,
        { key: 'survey', label: 'Survey repo' },
        { key: 'manifest', label: 'Write manifest' },
        { key: 'check', label: 'Check bundle' },
        { key: 'publish', label: 'Publish' },
      ];
  }
}

/** The title of the notice that shows a failed run's error. */
export function errorTitleFor(taskKind?: LocalAgentTaskKind): string {
  switch (taskKind) {
    case 'design_system_import':
    case undefined:
      return 'Could not complete design system import.';
    case 'journey_import':
      return 'Could not complete journey import.';
    case 'handoff_plan':
      return 'Could not generate implementation plan.';
    case 'handoff_code':
      return 'Could not complete code handoff.';
    case 'component_edits':
      return 'Could not apply component edits.';
    case 'component_import':
      return 'Could not complete component import.';
    case 'editor_chat':
      return 'Could not complete the request.';
    case 'trace':
      return 'Could not complete the trace.';
    case 'figma_import':
      return 'Could not complete Figma import.';
    case 'proposal':
      return 'Could not complete the proposal.';
    case 'export':
      return 'Could not complete the export.';
    case 'pr_review':
      return 'Could not complete the pull request review.';
  }
}

function succeededLeadFor(taskKind?: LocalAgentTaskKind): string {
  switch (taskKind) {
    case 'journey_import':
      return 'Imported.';
    case 'handoff_plan':
      return 'Plan ready.';
    case 'handoff_code':
      return 'Applied.';
    case 'component_edits':
      return 'Republished.';
    default:
      return 'Published.';
  }
}

export function derivePhases(snap: LocalAgentRunSnapshot): ImportPhase[] {
  const order = phaseOrderFor(snap.taskKind, Boolean(snap.repoUrl));
  const activeIdx = order.findIndex((p) => p.key === snap.phase);
  return order.map((item, idx) => {
    if (snap.state === 'succeeded') {
      return { key: item.key, label: item.label, state: 'done' };
    }
    if (snap.state === 'launched_external') {
      if (idx < order.length - 1) {
        return { key: item.key, label: item.label, state: 'done' };
      }
      return {
        key: item.key,
        label: item.label,
        state: 'current',
        awaitingUser: true,
      };
    }
    if (idx < activeIdx) {
      return { key: item.key, label: item.label, state: 'done' };
    }
    if (idx === activeIdx) {
      // A decline is the user's answer, not a failure. The step it stopped
      // at did not happen, so it shows as not reached.
      if (snap.declined) {
        return { key: item.key, label: item.label, state: 'pending' };
      }
      if (snap.state === 'failed' || snap.state === 'cancelled') {
        return { key: item.key, label: item.label, state: 'failed' };
      }
      return { key: item.key, label: item.label, state: 'current' };
    }
    return { key: item.key, label: item.label, state: 'pending' };
  });
}

export function deriveRunStatus(
  snap: LocalAgentRunSnapshot,
  succeededText: string,
): RunCardProps['status'] {
  if (snap.state === 'succeeded') {
    return {
      tone: 'success',
      lead: succeededLeadFor(snap.taskKind),
      text: succeededText,
    };
  }
  if (snap.state === 'launched_external') {
    return {
      tone: 'turn',
      lead: snap.headline,
      text: snap.detail,
    };
  }
  if (snap.state === 'failed') {
    return {
      tone: 'error',
      lead: snap.headline,
      text: snap.detail,
    };
  }
  if (snap.declined) {
    return {
      tone: 'neutral',
      lead: 'Declined.',
      text: 'No files were changed.',
    };
  }
  if (snap.state === 'cancelled') {
    return {
      tone: 'neutral',
      lead: 'Cancelled.',
      text: snap.repoUrl
        ? 'Change the repository, or try again.'
        : 'Choose another folder, or try again.',
    };
  }
  return {
    tone: 'live',
    lead: snap.headline,
    text: snap.detail,
  };
}
