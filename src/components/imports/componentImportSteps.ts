// The steps a component import run shows, and which one it is on.

/** Failure phases that mean "we couldn't reach your machine", not "the code was wrong". */
export const FOLDER_CONNECTION_PHASES = new Set([
  'folder_connect_failed',
  'folder_relay_unconfigured',
  'folder_missing_attempt',
]);

export const COMPONENT_IMPORT_STEPS = ['prepare', 'locate', 'build', 'ready'];

/** The step a run phase belongs to, or `undefined` for a phase with no step. */
function stepForPhase(phase: string): string | undefined {
  if (FOLDER_CONNECTION_PHASES.has(phase)) return 'prepare';
  switch (phase) {
    case 'worker_claimed':
    case 'connecting_folder':
    case 'cloning_repo':
      return 'prepare';
    case 'locating_component':
      return 'locate';
    case 'component_located':
    case 'inlining':
    case 'project_minted':
      return 'build';
    default:
      return undefined;
  }
}

/**
 * The step a cancelled or failed run reached. The run's phase is `cancelled`
 * or a failure phase such as `clone_failed` by then, so the step comes from
 * the last phase the worker wrote to the transcript. A run that stops during
 * the clone stays at "Prepare", with no later step done.
 */
function stepFromTranscript(turns: ReadonlyArray<{ kind: string; content: string }>): string {
  let step = 'prepare';
  for (const turn of turns) {
    if (turn.kind !== 'phase') continue;
    let phase: unknown;
    try {
      phase = (JSON.parse(turn.content) as { phase?: unknown }).phase;
    } catch {
      continue;
    }
    const found = typeof phase === 'string' ? stepForPhase(phase) : undefined;
    if (found) step = found;
  }
  return step;
}

/**
 * The step a run is on. The run's `status` is coarse (`queued`, `building`,
 * `idle`) and the detail is in `currentPhase`, so the phase is read first and
 * `status` only for the end states.
 */
export function componentImportStep(
  status: string,
  currentPhase: string | undefined,
  turns: ReadonlyArray<{ kind: string; content: string }>,
): string {
  if (currentPhase === 'cancelled') return stepFromTranscript(turns);
  if (status === 'failed') {
    return (currentPhase && stepForPhase(currentPhase)) ?? stepFromTranscript(turns);
  }
  if (status === 'idle' || status === 'done') return 'ready';
  return (currentPhase && stepForPhase(currentPhase)) ?? (status === 'queued' ? 'prepare' : 'build');
}
