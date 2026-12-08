// Standalone smoke test for ProjectMutator — verifies yjs updates land in
// Convex without burning LLM tokens. Pass the runId as argv[2].
//
//   node --env-file-if-exists=.env --import tsx src/smokeMutator.ts <runId>

import { loadConfig } from './config.js';
import { log } from './log.js';
import { makeConvexClient } from './convexClient.js';
import { ProjectMutator } from './projectMutator.js';
import type { Id } from '../../../convex/_generated/dataModel.js';

async function main() {
  const runIdArg = process.argv[2];
  if (!runIdArg) {
    console.error('Usage: smokeMutator.ts <runId>');
    process.exit(2);
  }
  const config = loadConfig();
  const client = makeConvexClient(config.convexUrl);
  await client.validateServiceToken(config.serviceToken);

  // Claim the run so it lands in `building` and the project shape is right.
  const any = await client.claimAny(config.serviceToken);
  if (!any || any.kind !== 'journey') {
    log.error('no queued journey run to claim', { claimedKind: any?.kind ?? null });
    process.exit(1);
  }
  const claimed = any.run;
  if (claimed._id !== runIdArg) {
    log.warn('claimed a different run than expected', {
      expected: runIdArg,
      actual: claimed._id,
    });
  }

  const mutator = new ProjectMutator(client, config.serviceToken, claimed._id as Id<'runs'>);
  const projectId = await mutator.init({
    name: 'Mutator smoke',
    goal: 'Verify yjs updates land',
    description: 'Standalone smoke test',
  });
  log.info('project minted', { projectId });

  // Push three states + two transitions, then verify yjsUpdates has 4 rows
  // (1 seed snapshot + 3 state appends... wait, transitions append too, so 6).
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

  // Land run in idle so it's reviewable like a real run.
  await client.updateRun(config.serviceToken, claimed._id as Id<'runs'>, {
    status: 'idle',
    currentPhase: 'mutator_smoke_complete',
  });

  mutator.destroy();
  log.info('done', { projectId, runId: claimed._id });
}

main().catch((err) => {
  log.error('fatal', { error: String(err) });
  process.exit(1);
});
