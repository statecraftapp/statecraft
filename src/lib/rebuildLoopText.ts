// Text shown on a design system's settings and YAML pages when sync stopped
// starting builds for changes made during builds. The sync program adds the
// `rebuild_loop_stopped` warning to the design system's status. Its message
// names the files and the `statecraft.yaml` setting that fixes it.

export const REBUILD_LOOP_CODE = 'rebuild_loop_stopped';

export interface RebuildLoopNotice {
  title: string;
  message: string;
}

/** The notice for a status holding the warning, or null. */
export function rebuildLoopNotice(
  status: { warnings?: ReadonlyArray<{ code: string; message: string }> } | null | undefined,
): RebuildLoopNotice | null {
  const warning = status?.warnings?.find((w) => w.code === REBUILD_LOOP_CODE);
  if (!warning) return null;
  return { title: 'Changes made during builds no longer start builds', message: warning.message };
}
