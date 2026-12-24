import { useEffect, useRef, useState } from 'react';
import { runtimeConfig } from '../lib/runtimeConfig';
import { useAction, useMutation, useQuery } from '../../server/runtime/react';
import { useUnifiedSignOut } from '../lib/useUnifiedSignOut';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AccountLayout } from './AccountLayout';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { NotificationSettingsSection } from './NotificationSettingsRoute';
import {
  Avatar, Button, Field, IconTile, Input, Page, PageHeader, Row, SettingsSection, Stack, StatusDot, Table, TableCell,
  TableRow, Text,
} from '../ui';

const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

export function AccountProfileRoute() {
  const me = useQuery(api.users.me);
  const connectedAccounts = useQuery(api.users.myConnectedAccounts);
  const serverOptions = useQuery(api.signInOptions.get, {});
  const serverViewer = useQuery(api.serverSetup.viewer, runtimeConfig().localMode ? 'skip' : {});
  const ownedAloneShared = useQuery(
    api.users.mySharedWorkspacesOwnedAlone,
    runtimeConfig().localMode ? 'skip' : {},
  );
  const updateProfile = useMutation(api.users.updateProfile);
  const generateUploadUrl = useMutation(api.users.generateAvatarUploadUrl);
  const setAvatar = useMutation(api.users.setAvatar);
  const removeAvatar = useMutation(api.users.removeAvatar);
  const deleteAccount = useMutation(api.users.deleteAccount);
  const signOut = useUnifiedSignOut();
  const navigate = useNavigate();

  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const saveErr = useErrorState();
  const avatarErr = useErrorState();
  const deleteErr = useErrorState();
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (me?.name !== undefined && me?.name !== null) setName(me.name);
  }, [me?.name]);

  const dirty = me != null && name.trim() !== (me.name ?? '') && name.trim().length > 0;

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dirty) return;
    setSaving(true);
    saveErr.clearError();
    try {
      await updateProfile({ name: name.trim() });
    } catch (err) {
      saveErr.handleError(err, 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    avatarErr.clearError();
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      avatarErr.setError({
        code: 'VALIDATION',
        title: 'Wrong file type',
        message: 'Pick an image file (PNG, JPG, GIF, WebP).',
      });
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      avatarErr.setError({
        code: 'VALIDATION',
        title: 'File too large',
        message: 'Image must be under 2 MB.',
      });
      return;
    }
    setUploading(true);
    try {
      const uploadUrl = await generateUploadUrl();
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': file.type },
        body: file,
      });
      if (!res.ok) throw new Error(`Upload failed (${res.status})`);
      const { storageId } = (await res.json()) as { storageId: Id<'_storage'> };
      await setAvatar({ storageId });
    } catch (err) {
      avatarErr.handleError(err, 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteAccount = async () => {
    const typed = deleteConfirm.trim().toLowerCase();
    const actual = (me?.email ?? '').trim().toLowerCase();
    if (!actual || typed !== actual) {
      deleteErr.setError({
        code: 'VALIDATION',
        title: 'Confirmation mismatch',
        message: 'Email confirmation did not match.',
      });
      return;
    }
    setDeleting(true);
    deleteErr.clearError();
    try {
      await deleteAccount({ confirmEmail: deleteConfirm });
      await signOut();
      navigate({ to: '/', replace: true });
    } catch (err) {
      deleteErr.handleError(err, 'Delete failed');
      setDeleting(false);
    }
  };

  const handleRemoveAvatar = async () => {
    avatarErr.clearError();
    try {
      await removeAvatar();
    } catch (err) {
      avatarErr.handleError(err, 'Remove failed');
    }
  };

  return (
    <AccountLayout active="profile">
      <Page>
        <PageHeader
          title="Profile"
          description={
            runtimeConfig().localMode
              ? 'Your name and avatar.'
              : serverOptions?.email === true
                ? 'Your name, avatar and email notification settings. These apply in every workspace.'
                : 'Your name and avatar. These apply in every workspace.'
          }
        />

        <Stack>
          <SettingsSection
            title="Avatar"
            help={runtimeConfig().localMode ? 'Your photo in the account menu.' : 'Your photo across Statecraft.'}
          >
            <Stack gap={3}>
              <Row gap={5}>
                <Avatar
                  name={me?.name}
                  email={runtimeConfig().localMode ? undefined : me?.email}
                  imageUrl={me?.imageUrl}
                  size={72}
                  singleInitial
                />
                <Row gap={2} wrap>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={handleFilePick}
                  />
                  <Button
                    variant="primary"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {uploading ? 'Uploading…' : me?.imageUrl ? 'Replace' : 'Upload'}
                  </Button>
                  {me?.imageUrl && (
                    <Button variant="secondary" disabled={uploading} onClick={handleRemoveAvatar}>
                      Remove
                    </Button>
                  )}
                </Row>
              </Row>
              <Text as="p" size="xs" tone="secondary">
                PNG, JPG, GIF, or WebP. Max 2 MB.
              </Text>
              {avatarErr.error && (
                <ErrorBanner error={avatarErr.error} onDismiss={avatarErr.clearError} />
              )}
            </Stack>
          </SettingsSection>

          <SettingsSection
            title="Account"
            help={runtimeConfig().localMode ? 'Your name.' : 'Your name and sign-in email.'}
          >
            <Stack as="form" gap={4} onSubmit={handleSaveName}>
              <Field label="Name">
                <Input
                  type="text"
                  value={name}
                  maxLength={80}
                  onChange={(e) => setName(e.target.value)}
                  disabled={me == null}
                />
              </Field>
              {/* Local mode signs in a placeholder user whose email is not real. */}
              {!runtimeConfig().localMode && (
                <Field label="Email" hint="You cannot change your sign-in email here.">
                  <Input type="email" value={me?.email ?? ''} disabled />
                </Field>
              )}
              <Row>
                <Button type="submit" variant="primary" disabled={saving || !dirty}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </Row>
              {saveErr.error && (
                <ErrorBanner error={saveErr.error} onDismiss={saveErr.clearError} />
              )}
            </Stack>
          </SettingsSection>

          {/* One machine has no sign-in, so there are no accounts to link. */}
          {!runtimeConfig().localMode && (
            <ConnectedAccountsSection
              accounts={connectedAccounts}
              email={me?.email ?? null}
            />
          )}

          {connectedAccounts?.some((a) => a.provider === 'password') && <ChangePasswordSection />}

          {/* Email settings only mean something where the server sends email. */}
          {serverOptions?.email === true && <NotificationSettingsSection />}

          {/* A local install has one user; deleting it would delete everything. */}
          {!runtimeConfig().localMode && (
          <SettingsSection danger title="Delete account" help="This cannot be undone.">
            {serverViewer?.mustHandOver ? (
              <Stack gap={4} align="start">
                <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={460}>
                  You are the server owner, so you cannot delete your account while other people
                  use this server. Make someone else the server owner first.
                </Text>
                <Button onClick={() => navigate({ to: '/server' })}>Go to Server setup</Button>
              </Stack>
            ) : ownedAloneShared && ownedAloneShared.length > 0 ? (
              <Stack gap={4} align="start">
                <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={460}>
                  You are the only owner of{' '}
                  {ownedAloneShared.length === 1 ? 'a workspace' : 'workspaces'} other people use.
                  Deleting your account would delete{' '}
                  {ownedAloneShared.length === 1 ? 'it' : 'them'} and their work. Make someone else an
                  owner first.
                </Text>
                <Stack gap={2} align="start">
                  {ownedAloneShared.map((w) => (
                    <Button
                      key={w._id}
                      onClick={() =>
                        navigate({ to: '/w/$workspaceId/members', params: { workspaceId: w._id } })
                      }
                    >
                      {`Go to ${w.name} members`}
                    </Button>
                  ))}
                </Stack>
              </Stack>
            ) : (
            <Stack gap={4}>
              <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={460}>
                Deletes your account and your sign-in details. Workspaces only you
                are in are deleted, with all their projects and design systems. You
                are removed from every other workspace.
              </Text>
              <Field
                labelStyle="sentence"
                label={
                  <>
                    Type <Text as="strong" tone="primary">{me?.email ?? 'your email'}</Text> to confirm
                  </>
                }
              >
                <Input
                  type="email"
                  value={deleteConfirm}
                  onChange={(e) => {
                    setDeleteConfirm(e.target.value);
                    if (deleteErr.error) deleteErr.clearError();
                  }}
                  placeholder={me?.email ?? ''}
                  autoComplete="off"
                  disabled={deleting}
                />
              </Field>
              {deleteErr.error && (
                <ErrorBanner error={deleteErr.error} onDismiss={deleteErr.clearError} />
              )}
              <Row>
                <Button
                  variant="danger"
                  onClick={handleDeleteAccount}
                  disabled={
                    deleting ||
                    !me?.email ||
                    deleteConfirm.trim().toLowerCase() !== me.email.trim().toLowerCase()
                  }
                >
                  {deleting ? 'Deleting…' : 'Delete account permanently'}
                </Button>
              </Row>
            </Stack>
            )}
          </SettingsSection>
          )}
        </Stack>
      </Page>
    </AccountLayout>
  );
}

// Read-only "Connected accounts" — the sign-in identities linked to this user
// (issue #235). Connect/disconnect management is deferred; this just mirrors
// the mock's ● Connected rows. Order is fixed (GitHub, Google, password); only
// linked providers render.
const PROVIDER_ORDER = ['github', 'google', 'password'] as const;

function GitHubGlyph() {
  return (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38l-.01-1.35c-2.22.48-2.69-1.07-2.69-1.07-.36-.92-.89-1.17-.89-1.17-.72-.5.06-.49.06-.49.8.06 1.22.82 1.22.82.71 1.22 1.87.87 2.33.67.07-.52.28-.87.5-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48l-.01 2.2c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function providerMeta(provider: string, email: string | null): {
  name: string;
  subtitle: string;
  icon: React.ReactNode;
} | null {
  switch (provider) {
    case 'github':
      return { name: 'GitHub', subtitle: 'Connected', icon: <GitHubGlyph /> };
    case 'google':
      return {
        name: 'Google',
        subtitle: email ? `Connected as ${email}` : 'Connected',
        icon: (
          <Text size="md" weight="semibold" tone="secondary">
            G
          </Text>
        ),
      };
    case 'password':
      return {
        name: 'Email & password',
        subtitle: email ?? 'Connected',
        icon: (
          <Text size="md" tone="secondary">@</Text>
        ),
      };
    default:
      return null;
  }
}

function ConnectedAccountsSection({
  accounts,
  email,
}: {
  accounts: { provider: string }[] | undefined;
  email: string | null;
}) {
  const linked = new Set((accounts ?? []).map((a) => a.provider));
  const rows = PROVIDER_ORDER.filter((p) => linked.has(p))
    .map((p) => ({ provider: p as string, meta: providerMeta(p, email) }))
    .filter((r) => r.meta !== null) as {
    provider: string;
    meta: NonNullable<ReturnType<typeof providerMeta>>;
  }[];

  return (
    <SettingsSection
      title="Connected accounts"
      help="Sign in with any of these. Repo access for imports and pull requests is separate — manage it under Integrations."
    >
      {accounts === undefined ? (
        <Text as="p" size="sm" tone="secondary">
          Loading…
        </Text>
      ) : rows.length === 0 ? (
        <Text as="p" size="sm" tone="secondary">
          No linked sign-in identities.
        </Text>
      ) : (
        <Table columns="34px 1fr auto" label="Connected accounts">
          {rows.map((r) => (
            <TableRow key={r.provider}>
              <TableCell>
                <IconTile size={34}>
                  {r.meta.icon}
                </IconTile>
              </TableCell>
              <TableCell>
                <Stack>
                  <Text size="base" weight="medium">
                    {r.meta.name}
                  </Text>
                  <Text size="xs" tone="secondary">
                    {r.meta.subtitle}
                  </Text>
                </Stack>
              </TableCell>
              <TableCell align="end">
                <StatusDot tone="success" emphasis>
                  Connected
                </StatusDot>
              </TableCell>
            </TableRow>
          ))}
        </Table>
      )}
    </SettingsSection>
  );
}

function ChangePasswordSection() {
  const change = useAction(api.passwordAccounts.changePassword);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [working, setWorking] = useState(false);
  const [done, setDone] = useState(false);
  const { error, handleError, clearError } = useErrorState();
  return (
    <SettingsSection title="Password">
      <Stack
        as="form"
        gap={4}
        onSubmit={async (e) => {
          e.preventDefault();
          setWorking(true);
          setDone(false);
          clearError();
          try {
            await change({ currentPassword: current, newPassword: next });
            setCurrent('');
            setNext('');
            setDone(true);
          } catch (err) {
            handleError(err, 'Could not change your password');
          } finally {
            setWorking(false);
          }
        }}
      >
        <Field label="Current password">
          <Input type="password" required value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
        </Field>
        <Field label="New password" hint="At least 8 characters.">
          <Input type="password" required minLength={8} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
        </Field>
        {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
        {done ? <Text as="p" size="sm" tone="success">Your password has been changed.</Text> : null}
        <Row>
          <Button type="submit" disabled={working}>
            {working ? 'Changing…' : 'Change password'}
          </Button>
        </Row>
      </Stack>
    </SettingsSection>
  );
}
