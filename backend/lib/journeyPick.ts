import { inheritedFolderFields } from './folderRelay';

// The survey fields a picked journey's run is built from.
interface PickParent {
  workspaceId: unknown;
  userId: unknown;
  codingAgent?: unknown;
  repoSource: unknown;
  folderLocalPath?: string;
  designSystemId: unknown;
  framework: unknown;
}

interface PickedJourney {
  name: string;
  summary: string;
  keyFiles?: string[];
}

// The run `markJourneysPicked` starts for 1 journey picked from a survey. It
// reads the same repository or folder as the survey. In Local mode that
// includes the folder's recorded path, or no worker would claim the run.
export function pickedJourneyRun<P extends PickParent, RunId>(
  parent: P,
  parentRunId: RunId,
  journey: PickedJourney,
  now: number,
) {
  return {
    workspaceId: parent.workspaceId as P['workspaceId'],
    userId: parent.userId as P['userId'],
    parentRunId,
    // The user's coding agent builds its own picks, read from
    // `wait_for_user` (`agentRuns.ts`). Only the worker needs `queued`.
    status: parent.codingAgent ? ('building' as const) : ('queued' as const),
    codingAgent: parent.codingAgent as P['codingAgent'],
    repoSource: parent.repoSource as P['repoSource'],
    ...inheritedFolderFields(parent),
    designSystemId: parent.designSystemId as P['designSystemId'],
    framework: parent.framework as P['framework'],
    journeys: [] as never[],
    targetedJourney: parent.codingAgent
      ? { name: journey.name, summary: journey.summary, keyFiles: journey.keyFiles }
      : { name: journey.name, summary: journey.summary },
    queuedUserPrompts: [] as never[],
    createdAt: now,
    updatedAt: now,
  };
}
