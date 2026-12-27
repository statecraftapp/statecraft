import type { LocalAgentRunSnapshot } from '../../lib/desktopTypes';

export function localAgentImportCopy(
  snap: LocalAgentRunSnapshot,
  companionServerHost?: string | null,
  hasOpenProjectsAction = false,
): { heading: string; lede: string; succeededStatusText: string } {
  const heading =
    snap.state === 'succeeded'
      ? 'Components published'
      : snap.state === 'failed'
        ? 'Import stopped'
        : snap.state === 'cancelled'
          ? 'Import cancelled'
          : snap.state === 'launched_external'
            ? `Waiting for ${snap.clientLabel}`
            : `Importing ${snap.repoName}`;

  const lede =
    snap.state === 'succeeded'
      ? companionServerHost
        ? `Published to ${companionServerHost}. Any open browser tab on the team server advances automatically.`
        : hasOpenProjectsAction
          ? 'Your real components are ready on the canvas.'
          : 'Opening Projects with your real components ready on the canvas.'
      : snap.state === 'failed'
        ? 'Review the error below, or try again.'
        : snap.state === 'cancelled'
          ? 'Nothing was published to the workspace.'
          : snap.state === 'launched_external'
            ? companionServerHost
              ? `${snap.clientLabel} opened with the import request pre-filled. The browser tab on ${companionServerHost} opens Projects automatically when publish completes.`
              : `${snap.clientLabel} opened with the import request pre-filled. This window switches to Projects automatically as soon as publish completes.`
            : snap.phase === 'fetch'
              ? `Fetching ${snap.repoUrl ?? 'the repository'} to this computer. ${snap.clientLabel} starts when it is done.`
              : `${snap.clientLabel} is reading the repository, writing statecraft.yaml and checking the build. You review the import in Statecraft before it is published.`;

  const succeededStatusText = companionServerHost
    ? `Live rebuilds registered on this Mac for ${companionServerHost}.`
    : hasOpenProjectsAction
      ? 'Import complete'
      : 'Opening Projects…';

  return { heading, lede, succeededStatusText };
}
