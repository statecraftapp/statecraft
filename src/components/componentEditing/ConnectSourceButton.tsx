import React from 'react';
import { useMutation } from 'convex/react';
import { GitHubLogoIcon, DesktopIcon, Link2Icon } from '@radix-ui/react-icons';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { RepoUrlFields } from '../git/RepoUrlFields';
import { EMPTY_REPO_URL, isRepoUrl } from '../git/repoUrl';
import { OutboundModalShell } from '../outbound/OutboundModalShell';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import {
  bindDesignSystemFolder,
  canImportFolder,
  folderImportPlace,
  pickImportFolder,
} from '../../lib/folderImport';
import { Button, MenuItem, Popover, Stack, Text } from '../../ui';

// "Connect" — attach a source to a design system that has none (issue #164).
//
// Same shape as Handoff deliberately: one button → a destination popover → that
// destination's modal. Two sources, and the modal falls out of which you pick.
//
// A repository is the main choice: the team server fetches it, builds it and
// keeps its dev server running. A folder only works on the machine that has it.
type SourceKind = 'repo' | 'folder';

const MENU_WIDTH = 300;

export const ConnectSourceButton: React.FC<{
  workspaceId: Id<'workspaces'>;
  designSystemId: string;
  designSystemName: string;
}> = ({ workspaceId, designSystemId, designSystemName }) => {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [picked, setPicked] = React.useState<SourceKind | null>(null);

  // Escape and outside-click come from the Popover.

  // A folder source is reachable from the desktop app and from a browser on
  // the local one-machine stack; only a team server lacks a local process to
  // serve the files. Shown-but-disabled there so the reason is discoverable.
  const canUseFolder = canImportFolder();
  const place = folderImportPlace();

  return (
    <>
      <Popover
        open={menuOpen}
        onOpenChange={setMenuOpen}
        // Down: this sits mid-page, not in the bottom dock.
        side="bottom"
        align="end"
        sideOffset={6}
        width={MENU_WIDTH}
        label="Source kinds"
        trigger={
          <Button
            variant="secondary"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Connect this design system to the code its components live in"
          >
            <Link2Icon />
            Connect
          </Button>
        }
      >
        <Stack role="menu" aria-label="Source kinds">
          <MenuItem
            icon={<GitHubLogoIcon />}
            description="Your team sees new styles straight away"
            onClick={() => {
              setMenuOpen(false);
              setPicked('repo');
            }}
          >
            Git repository
          </MenuItem>
          <MenuItem
            icon={<DesktopIcon />}
            description={
              canUseFolder
                ? 'Only you see new styles straight away'
                : 'Run Statecraft locally or open the desktop app to connect a folder'
            }
            disabled={!canUseFolder}
            onClick={() => {
              setMenuOpen(false);
              setPicked('folder');
            }}
          >
            Folder on {place}
          </MenuItem>
        </Stack>
      </Popover>

      {picked === 'repo' && (
        <ConnectRepoModal
          workspaceId={workspaceId}
          designSystemId={designSystemId}
          designSystemName={designSystemName}
          onClose={() => setPicked(null)}
        />
      )}
      {picked === 'folder' && (
        <ConnectFolderModal
          workspaceId={workspaceId}
          designSystemId={designSystemId}
          onClose={() => setPicked(null)}
        />
      )}
    </>
  );
};

/** What a folder connection does not give the rest of the team. */
const FolderNote: React.FC = () => (
  <Text as="p" size="sm" tone="secondary" lineHeight="normal">
    Only you will see new styles straight away. Everyone else sees them after you publish. Pull
    requests need a repository.
  </Text>
);

const ConnectRepoModal: React.FC<{
  workspaceId: Id<'workspaces'>;
  designSystemId: string;
  designSystemName: string;
  onClose: () => void;
}> = ({ workspaceId, designSystemId, designSystemName, onClose }) => {
  const connect = useMutation(api.designSystems.connectRepoSource);
  const [repo, setRepo] = React.useState(EMPTY_REPO_URL);
  const [submitting, setSubmitting] = React.useState(false);
  const { error, handleError, clearError } = useErrorState();
  const canSubmit = isRepoUrl(repo.url) && !submitting;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    clearError();
    try {
      await connect({
        workspaceId,
        designSystemId: designSystemId as Id<'designSystems'>,
        source: { kind: 'url', url: repo.url.trim(), ref: repo.branch.trim() || undefined },
      });
      onClose();
    } catch (err) {
      handleError(err, 'Could not connect the repository');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <OutboundModalShell
      title="Connect a repository"
      subtitle="Connect the repository these components are written in. Statecraft fetches it, builds it and keeps it running, so your team sees new styles straight away."
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form="connect-repo-form" variant="primary" disabled={!canSubmit}>
            {submitting ? 'Connecting…' : 'Connect'}
          </Button>
        </>
      }
    >
      <Stack as="form" id="connect-repo-form" onSubmit={submit} gap={4}>
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
        <RepoUrlFields value={repo} onChange={setRepo} onPanel />
        <Text as="p" size="sm" tone="secondary" lineHeight="normal">
          Statecraft builds <strong>{designSystemName}</strong> from this repository from now on.
        </Text>
      </Stack>
    </OutboundModalShell>
  );
};

const ConnectFolderModal: React.FC<{
  workspaceId: Id<'workspaces'>;
  designSystemId: string;
  onClose: () => void;
}> = ({ workspaceId, designSystemId, onClose }) => {
  const connect = useMutation(api.designSystems.connectRepoSource);
  const [path, setPath] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const { error, handleError, clearError } = useErrorState();

  // Display name for the row. The PATH never leaves this machine — the row
  // carries a label only, exactly as folder import does (#223).
  const label = path ? (path.split('/').filter(Boolean).pop() ?? path) : '';

  const choose = async () => {
    clearError();
    try {
      const picked = await pickImportFolder();
      if (picked) setPath(picked);
    } catch (err) {
      handleError(err, 'Could not open the folder picker');
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!path || submitting) return;
    setSubmitting(true);
    clearError();
    try {
      // BOTH halves, or the connection is useless: the row records that a
      // source exists (which is what the component-editing gate reads), and the
      // daemon records where it is on this machine (which is what actually
      // serves the files). Neither is sufficient alone.
      await connect({
        workspaceId,
        designSystemId: designSystemId as Id<'designSystems'>,
        source: { kind: 'folder', label },
      });
      await bindDesignSystemFolder({ workspaceId, designSystemId, path });
      onClose();
    } catch (err) {
      handleError(err, 'Could not connect the folder');
    } finally {
      setSubmitting(false);
    }
  };

  const place = folderImportPlace();

  return (
    <OutboundModalShell
      title={`Connect a folder on ${place}`}
      subtitle="Point this design system at the checkout its components are written in, so they can be edited as projects and handed off straight into your working tree."
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="connect-folder-form"
            variant="primary"
            disabled={!path || submitting}
          >
            {submitting ? 'Connecting…' : 'Connect'}
          </Button>
        </>
      }
    >
      <Stack as="form" id="connect-folder-form" onSubmit={submit} gap={4}>
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
        <FolderNote />
        <Stack gap={2} align="start">
          <Button variant="secondary" onClick={() => void choose()}>
            {path ? 'Choose a different folder…' : 'Choose folder…'}
          </Button>
          {path && (
            <Text as="p" size="sm" tone="secondary" breakAll>
              {path}
            </Text>
          )}
        </Stack>
        <Text as="p" size="sm" tone="secondary" lineHeight="normal">
          The path stays on {place} — Statecraft records only the folder&rsquo;s name. Editing and
          handoff need local Statecraft running, since the files are served from here.
        </Text>
      </Stack>
    </OutboundModalShell>
  );
};
