// Which source a coding-agent component import reads.
//
// A design system keeps its stored repository source. Pull requests and
// preview builds go to that repository. When this machine has a folder
// connected for the design system, a component import that a coding agent
// carries out in Local mode reads that folder, so it sees the user's checkout
// and not the remote default branch.

export interface StoredRepoSource {
  kind: 'github' | 'git' | 'folder';
  label?: string;
}

/**
 * The folder source for a component import run, or null to use the design
 * system's stored source.
 *
 * The folder is used only in Local mode, only for a run a coding agent
 * carries out, and only when the editor found a folder connected for the
 * design system on this machine. A design system whose stored source is
 * already a folder keeps it.
 */
export function connectedFolderSource(
  stored: StoredRepoSource | undefined,
  connectedFolderLabel: string | undefined,
  opts: { localMode: boolean; codingAgent: boolean },
): { kind: 'folder'; label: string } | null {
  const label = connectedFolderLabel?.trim();
  if (!label || !opts.localMode || !opts.codingAgent) return null;
  if (stored?.kind === 'folder') return null;
  return { kind: 'folder', label };
}
