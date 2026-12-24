import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { workspaceDeleteText } from '../components/trash/trashText';
import { WorkspaceTokensPanel } from './WorkspaceTokensPanel';
import { runtimeConfig } from '../lib/runtimeConfig';
import {
  Button, Field, Input, Page, PageHeader, Row, SettingsSection, Stack, Text,
} from '../ui';

export function SettingsRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/settings' });
  const wsId = workspaceId as Id<'workspaces'>;
  const navigate = useNavigate();

  const workspaces = useQuery(api.workspaces.list);
  const me = useQuery(api.users.me);
  const members = useQuery(api.workspaces.members, { workspaceId: wsId });
  const projects = useQuery(api.projects.listForWorkspace, { workspaceId: wsId });
  const trashed = useQuery(api.trash.list, { workspaceId: wsId });
  const rename = useMutation(api.workspaces.rename);
  const leave = useMutation(api.workspaces.leave);
  const remove = useMutation(api.workspaces.remove);

  const current = workspaces?.find((w) => w._id === workspaceId);
  const myMembership = members?.find((m) => m.userId === me?._id);
  const localMode = runtimeConfig().localMode;
  // Local mode's one user owns every workspace, so the owner-only controls can
  // show before the member list loads.
  const isOwner = localMode || myMembership?.role === 'owner';
  const isEditor = isOwner || myMembership?.role === 'editor';
  const roleKnown = localMode || (me !== undefined && members !== undefined);
  const isSoleOwner =
    isOwner && (members?.filter((m) => m.role === 'owner').length ?? 0) <= 1;

  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const renameErr = useErrorState();
  const leaveErr = useErrorState();
  const deleteErr = useErrorState();

  useEffect(() => {
    if (current) setName(current.name);
  }, [current?.name]);

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || name.trim() === current?.name) return;
    setSaving(true);
    renameErr.clearError();
    try {
      await rename({ workspaceId: wsId, name: name.trim() });
    } catch (err) {
      renameErr.handleError(err, 'Rename failed');
    } finally {
      setSaving(false);
    }
  };

  const handleLeave = async () => {
    if (!confirm(`Leave "${current?.name}"? You'll lose access to its projects.`)) return;
    leaveErr.clearError();
    try {
      await leave({ workspaceId: wsId });
      navigate({ to: '/', replace: true });
    } catch (err) {
      leaveErr.handleError(err, 'Leave failed');
    }
  };

  const handleDelete = async () => {
    if (deleteConfirm !== current?.name) return;
    deleteErr.clearError();
    try {
      await remove({ workspaceId: wsId });
      navigate({ to: '/', replace: true });
    } catch (err) {
      deleteErr.handleError(err, 'Delete failed');
    }
  };

  return (
    <AppShell>
      <Page>
        <PageHeader
          title="Settings"
          description={localMode ? 'Rename or delete this workspace.' : 'Rename this workspace, manage API tokens, or leave or delete it.'}
        />

        <div>
          {/* General */}
          <SettingsSection title="General" help="The name shown in the workspace switcher.">
            <form onSubmit={handleRename}>
              <Stack gap={4}>
                <Stack maxWidth={420}>
                  <Field label="Workspace name" labelStyle="sentence">
                    <Input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      disabled={!isOwner}
                    />
                  </Field>
                </Stack>
                <Stack gap={3}>
                  {isOwner ? (
                    <Row>
                      <Button
                        type="submit"
                        variant="primary"
                        disabled={saving || !name.trim() || name.trim() === current?.name}
                      >
                        {saving ? 'Saving…' : 'Save changes'}
                      </Button>
                    </Row>
                  ) : roleKnown ? (
                    <Text as="p" size="xs" tone="secondary">
                      Only owners can rename the workspace.
                    </Text>
                  ) : null}
                  {renameErr.error && (
                    <ErrorBanner error={renameErr.error} onDismiss={renameErr.clearError} />
                  )}
                </Stack>
              </Stack>
            </form>
          </SettingsSection>

          {/* API tokens */}
          {!localMode && isEditor && current && (
            <SettingsSection
              title="API tokens"
              help="For headless publishing of live design systems from CI."
            >
              <WorkspaceTokensPanel
                workspaceId={wsId}
                workspaceSlug={current.slug}
                isEditor={isEditor}
              />
            </SettingsSection>
          )}

          {/* Leave workspace (there is one user in Local mode, so nobody to leave to) */}
          {!localMode && (
          <SettingsSection title="Leave workspace" help="Remove yourself from this workspace.">
            <Stack gap={3}>
              <Row gap={4} justify="between">
                <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={380}>
                  {isSoleOwner
                    ? 'You are the only owner. Make another member an owner before you leave, or delete the workspace.'
                    : "You'll lose access to this workspace's projects."}
                </Text>
                <Stack noShrink>
                  <Button variant="secondary" onClick={handleLeave} disabled={isSoleOwner}>
                    Leave
                  </Button>
                </Stack>
              </Row>
              {leaveErr.error && (
                <ErrorBanner error={leaveErr.error} onDismiss={leaveErr.clearError} />
              )}
            </Stack>
          </SettingsSection>
          )}

          {/* Delete workspace — danger zone */}
          {isOwner && (
            <SettingsSection danger title="Delete workspace" help="This cannot be undone.">
              <Stack gap={4}>
                <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={420}>
                  {projects && trashed
                    ? workspaceDeleteText(projects.length, trashed.length)
                    : 'Deletes this workspace and every project in it. You cannot undo this.'}
                </Text>
                <Stack maxWidth={360}>
                  <Field
                    labelStyle="sentence"
                    label={
                      <>
                        Type{' '}
                        <Text as="strong" tone="primary">{current?.name}</Text> to
                        confirm
                      </>
                    }
                  >
                    <Input
                      type="text"
                      value={deleteConfirm}
                      onChange={(e) => setDeleteConfirm(e.target.value)}
                      placeholder={current?.name}
                    />
                  </Field>
                </Stack>
                <Stack gap={3}>
                  <Row>
                    <Button
                      variant="danger"
                      onClick={handleDelete}
                      disabled={deleteConfirm !== current?.name}
                    >
                      Delete workspace permanently
                    </Button>
                  </Row>
                  {deleteErr.error && (
                    <ErrorBanner error={deleteErr.error} onDismiss={deleteErr.clearError} />
                  )}
                </Stack>
              </Stack>
            </SettingsSection>
          )}
        </div>
      </Page>
    </AppShell>
  );
}
