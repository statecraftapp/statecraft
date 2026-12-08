import { useMemo, type ReactNode } from 'react';
import { ActivityLog } from '../../ui';
import { toActivityEntries, type ActivityTurn } from './activityEntries';

// The run pages' agent activity: a run's transcript turns, read through
// toActivityEntries, drawn by the ActivityLog primitive. Replaces RunReasoning
// as each run page moves onto RunCard (phase 1 onwards).

export function RunActivity({
  turns,
  isLive,
  startedAt,
  composer,
  failed = false,
}: {
  turns: ActivityTurn[];
  isLive: boolean;
  /** The run's `createdAt`. */
  startedAt: number;
  composer?: ReactNode;
  /** A failed run opens expanded, so the reason stays on screen. */
  failed?: boolean;
}) {
  const entries = useMemo(() => toActivityEntries(turns), [turns]);
  return (
    <ActivityLog
      entries={entries}
      startedAt={startedAt}
      isLive={isLive}
      composer={composer}
      defaultCollapsed={!failed}
    />
  );
}
