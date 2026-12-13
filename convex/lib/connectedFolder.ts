// Which source a design system connected to a folder on this machine reads.
//
// In Local mode the folder a design system is built from is where its
// components live. A design system first imported from GitHub keeps that
// GitHub source after it is connected to a checkout. Component import then
// clones the remote default branch instead of reading the user's checkout.
// Connecting the folder replaces that stored source.

export interface StoredRepoSource {
  kind: 'github' | 'git' | 'folder';
  label?: string;
}

/**
 * The folder source to store when a design system is built from a connected
 * folder, or null to leave the stored source alone.
 *
 * It changes only in Local mode, only when the manifest has no `repo:` block
 * (that block wins, see `applyManifestRepo`), and only when the stored source
 * is not already that folder.
 */
export function connectedFolderSource(
  row: { repoSource?: StoredRepoSource; repoSourceFromManifest?: boolean },
  folderLabel: string | undefined,
  opts: { localMode: boolean; manifestHasRepo: boolean },
): { kind: 'folder'; label: string } | null {
  const label = folderLabel?.trim();
  if (!label || !opts.localMode || opts.manifestHasRepo || row.repoSourceFromManifest) return null;
  if (row.repoSource?.kind === 'folder' && row.repoSource.label === label) return null;
  return { kind: 'folder', label };
}
