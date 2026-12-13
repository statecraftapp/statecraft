// Interface text that differs between Local mode (`runtimeConfig().localMode`,
// one person on one computer) and a team server. Kept free of React so the
// unit tests can check both versions.

/** First sentence of the Anthropic API key card. */
export function anthropicKeyGateLede(localMode: boolean): string {
  return localMode
    ? 'To import without a coding agent, Statecraft needs an Anthropic API key.'
    : 'An import that runs on this server uses Claude, so it needs an Anthropic API key.';
}

/** Hint under the repository address field. */
export function repoUrlHint(localMode: boolean): string {
  return localMode
    ? 'For example, https://github.com/acme/ui. GitHub, GitLab or any Git server this computer can reach.'
    : 'For example, https://github.com/acme/ui. GitHub, GitLab or any Git server this Statecraft server can reach.';
}

/** Note on a design system page when the design system has no repository. */
export function notConnectedNote(sourceKind: string | undefined, localMode: boolean): string {
  if (localMode) {
    return sourceKind === 'folder'
      ? 'This design system uses a folder on this computer. Pull requests need a repository.'
      : 'Pull requests and component editing need a repository.';
  }
  return sourceKind === 'folder'
    ? 'This design system uses a folder on one computer. Your team sees new styles only after someone publishes. Pull requests need a repository.'
    : 'Your team sees new styles only after someone publishes. Pull requests and component editing need a repository.';
}

/** Descriptions for the "Connect" menu on a design system page. */
export function connectSourceDescriptions(
  localMode: boolean,
  canUseFolder: boolean,
): { repo: string; folder: string } {
  if (localMode) {
    return {
      repo: 'Send changes back as pull requests',
      folder: canUseFolder
        ? 'Build from the code on this computer'
        : 'Run Statecraft locally or open the desktop app to connect a folder',
    };
  }
  return {
    repo: 'Your team sees new styles straight away',
    folder: canUseFolder
      ? 'Only you see new styles straight away'
      : 'Run Statecraft locally or open the desktop app to connect a folder',
  };
}

/**
 * Which screen `/start?source=folder` shows. In Local mode the coding agent on
 * this computer does the import, so no Anthropic API key is needed.
 */
export function firstUseFolderStep(
  localMode: boolean,
  canImportFolder: boolean,
): 'agent' | 'folder' | 'download' {
  if (!canImportFolder) return 'download';
  return localMode ? 'agent' : 'folder';
}

/** Subtitle of the "Connect a repository" dialog on a design system page. */
export function connectRepoSubtitle(localMode: boolean): string {
  return localMode
    ? 'Connect the repository these components are written in. Statecraft fetches it and builds it.'
    : 'Connect the repository these components are written in. Statecraft fetches it, builds it and keeps it running, so your team sees new styles straight away.';
}

/** What a folder source does not give, shown when connecting a folder. */
export function folderSourceNote(localMode: boolean): string {
  return localMode
    ? 'Pull requests need a repository.'
    : 'Only you will see new styles straight away. Everyone else sees them after you publish. Pull requests need a repository.';
}

/** Whether the design system import form asks for a folder before a repository address. */
export function folderFirst(localMode: boolean, source: string | undefined): boolean {
  return source === 'folder' || (localMode && source === undefined);
}

/** Label beside the offer to import from GitHub or GitLab without a coding agent. */
export function serverImportMeta(localMode: boolean): string {
  return localMode ? 'Needs an Anthropic API key' : 'Runs on the server';
}
