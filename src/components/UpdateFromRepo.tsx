import React from 'react';
import { useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button, Callout, Row, Stack, Text } from '../ui';
import { OutboundModalShell } from './outbound/OutboundModalShell';
import { ErrorBanner } from './ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { gitHostBaseUrl } from '../../convex/lib/ssrfGuard';

// "Update from repo" on a design system's settings page. The server fetches
// the repo, publishes it and restarts its dev server. See
// `convex/repoUpdates.ts`. The same request is made by
// `statecraft design-system update`.

type RepoUpdate = Doc<'designSystems'>['repoUpdate'];

export function UpdateFromRepoButton({
  designSystemId,
  repoUpdate,
}: {
  designSystemId: Id<'designSystems'>;
  repoUpdate: RepoUpdate;
}) {
  const request = useMutation(api.repoUpdates.requestRepoUpdate);
  const [sending, setSending] = React.useState(false);
  const busy = sending || repoUpdate?.status === 'queued' || repoUpdate?.status === 'running';
  return (
    <Button
      disabled={busy}
      onClick={async () => {
        setSending(true);
        try {
          await request({ designSystemId });
        } finally {
          setSending(false);
        }
      }}
    >
      {busy ? 'Updating…' : 'Update from repo'}
    </Button>
  );
}

export function RepoUpdateStatus({ repoUpdate }: { repoUpdate: RepoUpdate }) {
  if (!repoUpdate) return null;
  if (repoUpdate.status === 'queued' || repoUpdate.status === 'running') {
    return (
      <Callout
        tone="accent"
        size="sm"
        title="Updating from the repo"
        note="The server is fetching the repo, then building and publishing it. This usually takes 1 to 5 minutes."
      />
    );
  }
  const when = repoUpdate.completedAtMs
    ? new Date(repoUpdate.completedAtMs).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : undefined;
  if (repoUpdate.status === 'failed') {
    return (
      <Callout
        tone="error"
        size="sm"
        title="The update from the repo failed"
        meta={when}
        note={repoUpdate.error}
      />
    );
  }
  return (
    <Callout
      tone="success"
      size="sm"
      title={repoUpdate.commit ? <>Updated from the repo at commit <code>{repoUpdate.commit}</code></> : 'Updated from the repo'}
      meta={when}
    />
  );
}

type RepoSource = Doc<'designSystems'>['repoSource'];

/** The address people type for a stored repository. */
function repoUrl(source: NonNullable<RepoSource>): string | null {
  if (source.kind === 'github' && source.repo) return `https://github.com/${source.repo}`;
  if (source.kind === 'git' && source.host && source.repoPath) return `${gitHostBaseUrl(source.host)}/${source.repoPath}`;
  return null;
}

/**
 * Which repository the team server builds this design system from, or what is
 * missing without one.
 */
export function RepoSourceStatus({
  workspaceId,
  designSystemId,
  designSystemName,
  repoSource,
  fromManifest,
}: {
  workspaceId: Id<'workspaces'>;
  designSystemId: Id<'designSystems'>;
  designSystemName: string;
  repoSource: RepoSource;
  fromManifest: boolean;
}) {
  const [removing, setRemoving] = React.useState(false);
  const url = repoSource ? repoUrl(repoSource) : null;
  if (!url) {
    return (
      <Callout
        tone="warning"
        size="sm"
        title="Not connected to a repository"
        note={
          repoSource?.kind === 'folder'
            ? 'This design system uses a folder on one computer. Your team sees new styles only after someone publishes. Pull requests need a repository.'
            : 'Your team sees new styles only after someone publishes. Pull requests and component editing need a repository.'
        }
      />
    );
  }
  return (
    <Row gap={3} align="center" justify="between" wrap>
      <Text as="p" size="sm" tone="secondary">
        Repository: {url}
        {repoSource?.ref ? <>, branch <code>{repoSource.ref}</code></> : null}.
        {fromManifest ? ' Set in statecraft.yaml. To change or remove it, edit that file and publish.' : null}
      </Text>
      {/* A repository set in statecraft.yaml would come back on the next publish. */}
      {!fromManifest && (
        <Button size="sm" variant="secondary" onClick={() => setRemoving(true)}>
          Remove repository
        </Button>
      )}
      {removing && (
        <RemoveRepoModal
          workspaceId={workspaceId}
          designSystemId={designSystemId}
          designSystemName={designSystemName}
          url={url}
          onClose={() => setRemoving(false)}
        />
      )}
    </Row>
  );
}

function RemoveRepoModal({
  workspaceId,
  designSystemId,
  designSystemName,
  url,
  onClose,
}: {
  workspaceId: Id<'workspaces'>;
  designSystemId: Id<'designSystems'>;
  designSystemName: string;
  url: string;
  onClose: () => void;
}) {
  const remove = useMutation(api.designSystems.removeRepoSource);
  const [submitting, setSubmitting] = React.useState(false);
  const { error, handleError, clearError } = useErrorState();
  const submit = async () => {
    setSubmitting(true);
    clearError();
    try {
      await remove({ workspaceId, designSystemId });
      onClose();
    } catch (err) {
      handleError(err, 'Could not remove the repository');
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <OutboundModalShell
      title="Remove the repository"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="danger" onClick={submit} disabled={submitting}>
            {submitting ? 'Removing…' : 'Remove repository'}
          </Button>
        </>
      }
    >
      <Stack gap={3}>
        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
        <Text as="p" size="sm" lineHeight="normal">
          <strong>{designSystemName}</strong> will no longer be built from {url}.
        </Text>
        <Text as="p" size="sm" tone="secondary" lineHeight="normal">
          The team server stops its dev server and deletes its copy. Frames use the last published version.
          Pull requests and component editing stop working until you connect a repository again.
        </Text>
      </Stack>
    </OutboundModalShell>
  );
}
