// What the user has decided about an import their coding agent is carrying
// out, as `wait_for_user` reports it to the agent. Pure, so it can be tested
// without a database. See `backend/agentRuns.ts`.

export type WaitDecision<RunId extends string = string> =
  | { decision: 'waiting'; message: string }
  | { decision: 'publish'; message: string }
  | { decision: 'change'; message: string; feedback: string[] }
  | {
      decision: 'build';
      message: string;
      journeys: Array<{ runId: RunId; name: string; summary: string; keyFiles: string[] }>;
    }
  | { decision: 'stop'; message: string };

export type DecisionRun<RunId extends string = string> =
  | { kind: 'dsImport'; status: string; currentPhase?: string }
  | {
      kind: 'journeyImport';
      status: string;
      currentPhase?: string;
      journeys: Array<{ name: string; summary: string; keyFiles: string[]; picked: boolean; childRunId?: RunId }>;
    };

/**
 * `feedback` is what the user wrote on the run page since the agent last
 * handed the run over. It is only read for a change request.
 */
export function decideForAgent<RunId extends string>(
  run: DecisionRun<RunId> | null,
  feedback: string[],
): WaitDecision<RunId> {
  if (!run) return { decision: 'stop', message: 'The import was deleted. Stop.' };
  if (run.kind === 'dsImport') {
    if (run.status === 'publishing') {
      return {
        decision: 'publish',
        message: 'The user pressed Publish. Call publish_local_design_system now with this runId.',
      };
    }
    if (run.status === 'done') {
      return { decision: 'stop', message: 'The design system is published. Nothing else to do.' };
    }
    if (run.status === 'failed' && run.currentPhase === 'cancelled') {
      return { decision: 'stop', message: 'The user cancelled the import. Stop.' };
    }
    if (run.status === 'analyzing' && run.currentPhase === 'refinement_queued') {
      return {
        decision: 'change',
        message:
          'The user asked for changes. Make them in statecraft.yaml, run check_local_design_system with this runId until it passes, then call wait_for_user again.',
        feedback,
      };
    }
    return { decision: 'waiting', message: 'The user has not decided yet. Call wait_for_user again.' };
  }
  if (run.status === 'failed') return { decision: 'stop', message: 'The import was cancelled. Stop.' };
  if (run.status === 'done') {
    const picked = run.journeys.filter((j) => j.picked && j.childRunId);
    if (picked.length === 0) return { decision: 'stop', message: 'The user picked no journeys. Stop.' };
    return {
      decision: 'build',
      message:
        'The user picked these journeys. Build each one under its own runId: call create_project with that runId, write its states, then call finish_import with that runId.',
      journeys: picked.map((j) => ({ runId: j.childRunId!, name: j.name, summary: j.summary, keyFiles: j.keyFiles })),
    };
  }
  return { decision: 'waiting', message: 'The user has not picked yet. Call wait_for_user again.' };
}

/**
 * From a run's transcript, what the user wrote since the turn that marks the
 * last hand-off to them (`marker`). Before any hand-off, everything they wrote.
 */
export function feedbackSince(
  turns: Array<{ role: string; kind: string; content: string }>,
  marker: string,
): string[] {
  let start = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].kind === 'phase' && turns[i].content === marker) {
      start = i + 1;
      break;
    }
  }
  return turns
    .slice(start)
    .filter((t) => t.role === 'user' && t.kind === 'message')
    .map((t) => t.content);
}
