import { useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { useWorkspaceRole } from '../hooks/useWorkspaceRole';
import { inviteLinkUrl, joinLinkUrl } from '../lib/inviteLinks';
import {
  ActionMenu, Avatar, Button, CopyField, Divider, Field, IconButton, Input, Modal, Page, PageHeader,
  Row, Select, Stack, StatusDot, Table, TableCell, TableRow, Tag, Text,
} from '../ui';

type Role = 'owner' | 'editor' | 'viewer';

// Member / Role / Status / kebab
const MEMBER_COLS = 'minmax(0, 2.2fr) 1fr 0.9fr 32px';

export function MembersRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/members' });
  const wsId = workspaceId as Id<'workspaces'>;

  const me = useQuery(api.users.me);
  const members = useQuery(api.workspaces.members, { workspaceId: wsId });
  const pending = useQuery(api.workspaces.pendingInvites, { workspaceId: wsId });
  const changeRole = useMutation(api.workspaces.changeMemberRole);
  const removeMember = useMutation(api.workspaces.removeMember);
  const revokeInvite = useMutation(api.workspaces.revokeInvite);

  const [inviteOpen, setInviteOpen] = useState(false);
  const memberErr = useErrorState();

  // One query, rather than cross-referencing `me` against the roster: this
  // settles in a single round trip, so `canManage` isn't briefly false for an
  // owner while `members` loads.
  const isOwner = useWorkspaceRole(wsId) === 'owner';
  const canManage = isOwner;

  const copyLink = (url: string) => {
    navigator.clipboard.writeText(url).catch(() => {});
  };

  return (
    <AppShell>
      <Page>
        <PageHeader
          title="Members"
          description={
            <>
              Invite teammates and manage who can access this workspace.{' '}
              <b>Owners</b> manage membership and workspace settings. <b>Editors</b> can
              change projects and design systems. <b>Viewers</b> can read and
              comment, but not edit.
            </>
          }
          actions={
            canManage && (
              <Button variant="primary" onClick={() => setInviteOpen(true)}>
                Invite people
              </Button>
            )
          }
        />

        <Stack gap={4}>
          {memberErr.error && <ErrorBanner error={memberErr.error} onDismiss={memberErr.clearError} />}

          <Table columns={MEMBER_COLS} label="Members">
            <TableRow header>
              <TableCell header>Member</TableCell>
              <TableCell header>Role</TableCell>
              <TableCell header>Status</TableCell>
              <TableCell header />
            </TableRow>

            {members?.map((m) => {
              const isSelf = m.userId === me?._id;
              return (
                <TableRow key={m._id}>
                  <TableCell>
                    <Row gap={3}>
                      <Avatar
                        name={m.name}
                        email={m.email}
                        imageUrl={m.imageUrl}
                        size={28}
                        tone={m.role === 'owner' ? 'accent' : 'neutral'}
                        tooltipSuffix={isSelf ? ' (you)' : undefined}
                      />
                      <Stack gap={0.5}>
                        <Row gap={2} align="baseline">
                          <Text weight="medium" tight>{m.name || m.email || '(unnamed)'}</Text>
                          {isSelf && <Text size="xs" tone="secondary" tight>(you)</Text>}
                        </Row>
                        {m.email && <Text size="xs" tone="secondary">{m.email}</Text>}
                      </Stack>
                    </Row>
                  </TableCell>

                  <TableCell>
                    {canManage && !isSelf ? (
                      <Select
                        size="sm"
                        aria-label={`Role for ${m.name || m.email}`}
                        value={m.role}
                        onChange={async (e) => {
                          memberErr.clearError();
                          try {
                            await changeRole({
                              memberId: m._id as Id<'workspaceMembers'>,
                              role: e.target.value as Role,
                            });
                          } catch (err) {
                            memberErr.handleError(err, 'Could not change role');
                          }
                        }}
                      >
                        <option value="owner">Owner</option>
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </Select>
                    ) : (
                      <Tag capitalize>{m.role}</Tag>
                    )}
                  </TableCell>

                  <TableCell>
                    <StatusDot tone="success">Active</StatusDot>
                  </TableCell>

                  <TableCell align="end">
                    <ActionMenu
                      disabled={!canManage || isSelf}
                      actions={[
                        {
                          label: 'Remove',
                          danger: true,
                          onSelect: async () => {
                            if (!confirm(`Remove ${m.name || m.email}?`)) return;
                            memberErr.clearError();
                            try {
                              await removeMember({ memberId: m._id as Id<'workspaceMembers'> });
                            } catch (err) {
                              memberErr.handleError(err, 'Could not remove member');
                            }
                          },
                        },
                      ]}
                    />
                  </TableCell>
                </TableRow>
              );
            })}

            {canManage &&
              pending?.map((inv) => (
                <TableRow key={inv._id}>
                  <TableCell>
                    <Row gap={3}>
                      <Avatar email={inv.email} size={28} tone="pending" singleInitial />
                      <Stack gap={0.5}>
                        <Text weight="medium" tone="secondary" tight truncate>{inv.email}</Text>
                        <Text size="xs" tone="secondary">Invited {invitedAgo(inv.createdAt)}</Text>
                      </Stack>
                    </Row>
                  </TableCell>

                  <TableCell>
                    <Tag capitalize>{inv.role}</Tag>
                  </TableCell>

                  <TableCell>
                    <StatusDot tone="warning">Pending</StatusDot>
                  </TableCell>

                  <TableCell align="end">
                    <ActionMenu
                      actions={[
                        { label: 'Copy invite link', onSelect: () => copyLink(inviteLinkUrl(inv.token)) },
                        {
                          label: 'Revoke invite',
                          danger: true,
                          onSelect: async () => {
                            if (!confirm(`Revoke invite for ${inv.email}?`)) return;
                            memberErr.clearError();
                            try {
                              await revokeInvite({ inviteId: inv._id as Id<'workspaceInvites'> });
                            } catch (err) {
                              memberErr.handleError(err, 'Could not revoke invite');
                            }
                          },
                        },
                      ]}
                    />
                  </TableCell>
                </TableRow>
              ))}
          </Table>
        </Stack>
      </Page>

      {inviteOpen && canManage && (
        <InvitePeopleModal workspaceId={wsId} onClose={() => setInviteOpen(false)} />
      )}
    </AppShell>
  );
}

/**
 * The reusable team link, one per workspace. Owner-only, so the caller gates on
 * `canManage`. Distinct from the per-email invites in the roster below: this one
 * has no expiry and no use cap, and is meant to be pasted somewhere once.
 */
const JOIN_ROLES = [
  { role: 'editor' as const, label: 'Editor', blurb: 'can create and edit projects' },
  { role: 'viewer' as const, label: 'Viewer', blurb: 'can read and comment' },
];

/**
 * The two standing team links, one per role. They sit side by side rather than
 * one link with a role toggle: a toggle meant re-roling a URL that was already
 * pasted somewhere, and the only honest thing it could do was change the role
 * for future joins only — a caveat the UI then had to carry. Two links have no
 * such caveat, and hand out either without touching the other.
 */
function TeamLinkBlock({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const links = useQuery(api.workspaces.joinLinks, { workspaceId });
  const createLink = useMutation(api.workspaces.createJoinLink);
  const revoke = useMutation(api.workspaces.revokeJoinLink);
  const [busyRole, setBusyRole] = useState<'editor' | 'viewer' | null>(null);
  const err = useErrorState();

  const run = async (
    role: 'editor' | 'viewer',
    fn: () => Promise<unknown>,
    fallback: string,
  ) => {
    setBusyRole(role);
    err.clearError();
    try {
      await fn();
    } catch (e) {
      err.handleError(e, fallback);
    } finally {
      setBusyRole(null);
    }
  };

  return (
    <>
      <Divider label="team invite links" />

      <Text as="p" size="sm" tone="secondary">
        Anyone who opens one of these joins at that role. They do not expire.
      </Text>

      {err.error && <ErrorBanner error={err.error} onDismiss={err.clearError} compact />}

      {links === undefined ? (
        <Text as="p" size="sm" tone="secondary">
          Loading…
        </Text>
      ) : (
        JOIN_ROLES.map(({ role, label, blurb }) => (
          <TeamLinkRow
            key={role}
            label={label}
            blurb={blurb}
            link={links[role]}
            busy={busyRole === role}
            onCreate={() =>
              run(
                role,
                async () => {
                  await createLink({ workspaceId, role });
                },
                'Could not create the link',
              )
            }
            onRefresh={() => {
              if (
                !confirm(
                  `Refresh the ${label.toLowerCase()} link? The current one stops working straight away. People who already joined keep their access.`,
                )
              )
                return;
              void run(
                role,
                async () => {
                  await createLink({ workspaceId, role });
                },
                'Could not refresh the link',
              );
            }}
            onRevoke={() => {
              if (
                !confirm(
                  `Revoke the ${label.toLowerCase()} link? Nobody new can join with it. People who already joined keep their access.`,
                )
              )
                return;
              void run(
                role,
                async () => {
                  await revoke({ workspaceId, role });
                },
                'Could not revoke the link',
              );
            }}
          />
        ))
      )}
    </>
  );
}

function TeamLinkRow({
  label,
  blurb,
  link,
  busy,
  onCreate,
  onRefresh,
  onRevoke,
}: {
  label: string;
  blurb: string;
  link: { token: string } | null;
  busy: boolean;
  onCreate: () => void;
  onRefresh: () => void;
  onRevoke: () => void;
}) {
  const url = link ? joinLinkUrl(link.token) : null;

  return (
    <Stack gap={2}>
      <Row gap={2} align="baseline">
        <Text size="sm" weight="medium">{label}</Text>
        <Text size="xs" tone="secondary">{blurb}</Text>
      </Row>

      {!url ? (
        <Row>
          <Button size="sm" disabled={busy} onClick={onCreate}>
            {busy ? 'Creating…' : `Create ${label.toLowerCase()} link`}
          </Button>
        </Row>
      ) : (
        <CopyField
          value={url}
          label={`${label} invite link`}
          size="sm"
          actions={
            <>
              <IconButton
                label={`Refresh the ${label.toLowerCase()} link`}
                title="Revoke this link and mint a new URL"
                disabled={busy}
                onClick={onRefresh}
              >
                <RefreshIcon />
              </IconButton>
              <IconButton
                label={`Revoke the ${label.toLowerCase()} link`}
                title="Turn this link off"
                tone="danger"
                disabled={busy}
                onClick={onRevoke}
              >
                <CrossIcon />
              </IconButton>
            </>
          }
        />
      )}
    </Stack>
  );
}

function RefreshIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M4 4l8 8M12 4l-8 8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function InvitePeopleModal({
  workspaceId,
  onClose,
}: {
  workspaceId: Id<'workspaces'>;
  onClose: () => void;
}) {
  const createInvite = useMutation(api.workspaces.invite);
  // Without email on this server, the invite is only a link the owner sends themselves.
  const sendsEmail = useQuery(api.signInOptions.get, {})?.email === true;
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [submitting, setSubmitting] = useState(false);
  const [generatedLink, setGeneratedLink] = useState<string | null>(null);
  const err = useErrorState();

  const submit = async () => {
    const addr = email.trim();
    if (!addr || submitting) return;
    setSubmitting(true);
    err.clearError();
    try {
      const token = await createInvite({ workspaceId, email: addr, role });
      setGeneratedLink(inviteLinkUrl(token));
      setEmail('');
    } catch (e2) {
      err.handleError(e2, 'Invite failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      variant="sheet"
      title="Invite people"
      description={
        sendsEmail
          ? 'Invite one person by email, or share a team link below with everyone at once.'
          : 'Create an invite link for one person, or share a team link below with everyone at once. This server does not send email, so you send the link yourself.'
      }
      onClose={onClose}
      onSubmit={submit}
      width={440}
      footer={
        <>
          <Button onClick={onClose}>{generatedLink ? 'Done' : 'Cancel'}</Button>
          <Button type="submit" variant="primary" disabled={!email.trim() || submitting}>
            {submitting
              ? 'Generating…'
              : generatedLink
                ? 'Invite another'
                : sendsEmail
                  ? 'Send invite'
                  : 'Create invite link'}
          </Button>
        </>
      }
    >
      <Stack gap={4}>
        <Field label="Email address" labelStyle="sentence">
          <Input
            autoFocus
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="teammate@example.com"
            required
          />
        </Field>

        <Field label="Role" labelStyle="sentence">
          <Select value={role} onChange={(e) => setRole(e.target.value as 'editor' | 'viewer')}>
            <option value="editor">Editor — can create &amp; edit projects</option>
            <option value="viewer">Viewer — read-only access</option>
          </Select>
        </Field>

        {generatedLink && (
          <>
            <Divider label="invite link" />
            <CopyField value={generatedLink} label="Invite link" />
            <Text as="p" size="xs" tone="secondary">
              {sendsEmail
                ? 'An email with this link is on its way. You can also send the link yourself. It can be used once.'
                : 'Send this link to the person you are inviting. It can be used once.'}
            </Text>
          </>
        )}

        {err.error && <ErrorBanner error={err.error} onDismiss={err.clearError} compact />}

        <TeamLinkBlock workspaceId={workspaceId} />
      </Stack>
    </Modal>
  );
}

function invitedAgo(ts: number): string {
  const diff = Date.now() - ts;
  const d = Math.floor(diff / 86400000);
  if (d >= 1) return d === 1 ? 'yesterday' : `${d} days ago`;
  const h = Math.floor(diff / 3600000);
  if (h >= 1) return `${h}h ago`;
  const m = Math.floor(diff / 60000);
  if (m >= 1) return `${m}m ago`;
  return 'just now';
}
