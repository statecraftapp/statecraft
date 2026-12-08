import React from 'react';
import { useMutation } from 'convex/react';
import { GitHubLogoIcon, DesktopIcon, Link2Icon } from '@radix-ui/react-icons';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { RepoField, type GitSourceValue } from '../outbound/RepoField';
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
// This RECORDS where the source lives; it does not re-read the catalogue from
// it. Both modals say so, because the failure it prevents is quiet: connect a
// repo whose components don't match this row's, and the inline agent goes
// hunting for components that aren't there.

// 'repo' covers every remote host — the choice between them is made INSIDE the
// modal by `RepoField`, which only shows a host picker when more than one is
// actually possible. A third popover row per host would have made the menu grow
// with the provider list for no gain (issue #207).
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
            description="Point at the repo these components live in"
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
                ? 'Choose the checkout these components live in'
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
          designSystemName={designSystemName}
          onClose={() => setPicked(null)}
        />
      )}
    </>
  );
};

/** Shared caveat. Connecting records a location; it does not re-read anything. */
const MismatchNote: React.FC<{ name: string }> = ({ name }) => (
  <Text as="p" size="sm" tone="secondary" lineHeight="normal">
    This records where <strong>{name}</strong>&rsquo;s components live so they can be edited and
    handed off. It doesn&rsquo;t re-read the catalogue — so point it at the repo these components
    actually came from. If they don&rsquo;t match, re-import the design system instead.
  </Text>
);

const ConnectRepoModal: React.FC<{
  workspaceId: Id<'workspaces'>;
  designSystemId: string;
  designSystemName: string;
  onClose: () => void;
}> = ({ workspaceId, designSystemId, designSystemName, onClose }) => {
  const connect = useMutation(api.designSystems.connectRepoSource);
  const [repo, setRepo] = React.useState('');
  const [gitSource, setGitSource] = React.useState<GitSourceValue | null>(null);
  const [ghReady, setGhReady] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const { error, handleError, clearError } = useErrorState();

  // A GitLab path may nest, so the two-segment rule is GitHub's alone.
  const repoValid = gitSource ? true : /^[^/\s]+\/[^/\s]+$/.test(repo.trim());
  const canSubmit = repoValid && ghReady && !submitting;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    clearError();
    try {
      await connect({
        workspaceId,
        designSystemId: designSystemId as Id<'designSystems'>,
        source: gitSource
          ? {
              kind: 'git',
              host: gitSource.host,
              repoPath: gitSource.repoPath,
              connectionId: gitSource.connectionId,
            }
          : { kind: 'github', repo: repo.trim() },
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
      subtitle="Point this design system at the repository its components are written in, so they can be edited as projects and handed off as pull or merge requests."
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
        <MismatchNote name={designSystemName} />
        <RepoField
          allowed={['github', 'gitlab']}
          value={repo}
          onChange={setRepo}
          gitSource={gitSource}
          onGitSourceChange={setGitSource}
          onReadyChange={setGhReady}
        />
      </Stack>
    </OutboundModalShell>
  );
};

const ConnectFolderModal: React.FC<{
  workspaceId: Id<'workspaces'>;
  designSystemId: string;
  designSystemName: string;
  onClose: () => void;
}> = ({ workspaceId, designSystemId, designSystemName, onClose }) => {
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
        <MismatchNote name={designSystemName} />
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
