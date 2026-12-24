// Standalone smoke test for ProjectMutator. It checks that yjs updates land in
// Backend without spending LLM tokens. Pass the runId as argv[2].
//
//   node --env-file-if-exists=.env --import tsx src/smokeMutator.ts <runId>

import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { log } from './log.js';
import { makeBackendClient, type BackendClientWrapper } from './backendClient.js';
import { ProjectMutator } from './projectMutator.js';
import type { Id } from '../../../backend/_generated/dataModel.js';

/** The parts of `ProjectMutator` the smoke test uses. */
export interface SmokeMutator {
  init(meta: { name: string; goal: string; description: string }): Promise<string>;
  appendState(state: { id: string; name: string; jsx: string }): Promise<void>;
  appendTransition(t: { id: string; fromStateId: string; toStateId: string; label: string }): Promise<void>;
  destroy(): void;
}

export type MakeSmokeMutator = (
  client: BackendClientWrapper,
  runToken: string,
  runId: Id<'runs'>,
) => SmokeMutator;

const makeProjectMutator: MakeSmokeMutator = (client, runToken, runId) =>
  new ProjectMutator(client, runToken, runId);

/**
 * Claim a queued journey run, write a small project into it, and leave the run
 * idle. It returns false when there is no journey run to claim.
 *
 * The worker token only claims the run. Every write uses the run token from
 * the claim, as the worker does, and the run token is released at the end.
 */
export async function runMutatorSmoke(
  client: BackendClientWrapper,
  workerToken: string,
  expectedRunId: string,
  makeMutator: MakeSmokeMutator = makeProjectMutator,
): Promise<boolean> {
  // Claim the run so it lands in `building` and the project shape is right.
  const any = await client.claimAny(workerToken);
  if (!any || any.kind !== 'journey') {
    log.error('no queued journey run to claim', { claimedKind: any?.kind ?? null });
    if (any) await client.releaseRunToken(any.runToken);
    return false;
  }
  const claimed = any.run;
  const runToken = any.runToken;
  if (claimed._id !== expectedRunId) {
    log.warn('claimed a different run than expected', {
      expected: expectedRunId,
      actual: claimed._id,
    });
  }

  const mutator = makeMutator(client, runToken, claimed._id as Id<'runs'>);
  try {
    const projectId = await mutator.init({
      name: 'Mutator smoke',
      goal: 'Verify yjs updates land',
      description: 'Standalone smoke test',
    });
    log.info('project minted', { projectId });

    // 1 seed snapshot, then 1 append for each state and transition.
    await mutator.appendState({ id: 's-idle-00', name: 'idle', jsx: '<div>idle</div>' });
    await mutator.appendState({ id: 's-loading-01', name: 'loading', jsx: '<div>loading</div>' });
    await mutator.appendState({ id: 's-done-02', name: 'done', jsx: '<div>done</div>' });
    await mutator.appendTransition({
      id: 't-go-00',
      fromStateId: 's-idle-00',
      toStateId: 's-loading-01',
      label: 'go',
    });
    await mutator.appendTransition({
      id: 't-finish-01',
      fromStateId: 's-loading-01',
      toStateId: 's-done-02',
      label: 'finish',
    });
    log.info('appended 3 states + 2 transitions');

    // Leave the run idle so it can be reviewed like a real run.
    await client.updateRun(runToken, claimed._id as Id<'runs'>, {
      status: 'idle',
      currentPhase: 'mutator_smoke_complete',
    });
    log.info('done', { projectId, runId: claimed._id });
    return true;
  } finally {
    mutator.destroy();
    await client.releaseRunToken(any.runToken);
  }
}

async function main() {
  const runIdArg = process.argv[2];
  if (!runIdArg) {
    console.error('Usage: smokeMutator.ts <runId>');
    process.exit(2);
  }
  const config = loadConfig();
  const client = makeBackendClient(config.backendUrl);
  await client.validateServiceToken(config.serviceToken);
  const ok = await runMutatorSmoke(client, config.serviceToken, runIdArg);
  if (!ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log.error('fatal', { error: String(err) });
    process.exit(1);
  });
}
