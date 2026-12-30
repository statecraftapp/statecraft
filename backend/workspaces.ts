import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { auth } from './auth';
import { internal } from './_generated/api';
import { throwAppError } from './lib/appErrors';
import { localSingleUserEnabled } from './localUser';
import { resolveImageUrl } from './users';
import { sendUpgradeNotice } from './upgradeNotice';
import { deleteProjectCascade } from './projects';
import {
  deleteDesignSystemBody,
  deleteDesignSystemBundleBlobs,
} from './lib/designSystemBodies';
import { deleteShotsFor } from './designSystemShots';
import { deleteMemberBuildFailures } from './lib/memberBuildFailures';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function requireUserId(ctx: QueryCtx | MutationCtx) {
  const userId = await auth.getUserId(ctx);
  if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
  return userId;
}

export async function requireMembershipForUser(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
  userId: Id<'users'>,
  minRole: 'owner' | 'editor' | 'viewer' = 'viewer',
): Promise<Doc<'workspaceMembers'>> {
  const member = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_workspace_user', (q) => q.eq('workspaceId', workspaceId).eq('userId', userId))
    .unique();
  if (!member) {
    throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'workspace' });
  }
  const order = { viewer: 0, editor: 1, owner: 2 } as const;
  if (order[member.role] < order[minRole]) {
    throwAppError('FORBIDDEN_ROLE', { hint: minRole });
  }
  return member;
}

export async function requireMembership(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
  minRole: 'owner' | 'editor' | 'viewer' = 'viewer',
): Promise<Doc<'workspaceMembers'>> {
  const userId = await requireUserId(ctx);
  return requireMembershipForUser(ctx, workspaceId, userId, minRole);
}

// Non-throwing role lookup, mirroring `getMyRole`'s posture. Use this (or
// `hasMembership` below) in reactively-subscribed queries so a mid-session
// role or membership change (user removed / left / demoted / switched
// accounts) degrades to an empty result instead of a thrown
// FORBIDDEN_MEMBERSHIP / FORBIDDEN_ROLE. Backend re-runs every live query when
// the `workspaceMembers` row changes, and a throw there either blanks the app
// through the root error boundary or surfaces as Bugsink noise (the route gate
// already renders <NoWorkspaceAccess />).
// Mutations and non-reactive reads should keep using `requireMembership`.
export async function membershipRole(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
): Promise<'owner' | 'editor' | 'viewer' | null> {
  const userId = await auth.getUserId(ctx);
  if (!userId) return null;
  const member = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_workspace_user', (q) =>
      q.eq('workspaceId', workspaceId).eq('userId', userId),
    )
    .unique();
  return member?.role ?? null;
}

export async function hasMembership(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
): Promise<boolean> {
  return (await membershipRole(ctx, workspaceId)) !== null;
}

async function findAvailableWorkspaceSlug(ctx: MutationCtx, base: string): Promise<string> {
  let candidate = base;
  let counter = 2;
  while (true) {
    const existing = await ctx.db
      .query('workspaces')
      .withIndex('by_slug', (q) => q.eq('slug', candidate))
      .unique();
    if (!existing) return candidate;
    candidate = `${base}-${counter++}`;
  }
}

export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const memberships = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    const workspaces = await Promise.all(
      memberships.map(async (m) => {
        const ws = await ctx.db.get(m.workspaceId);
        return ws ? { ...ws, role: m.role } : null;
      }),
    );
    return workspaces.filter((w): w is NonNullable<typeof w> => w !== null);
  },
});

export const create = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const userId = await requireUserId(ctx);
    const slug = await findAvailableWorkspaceSlug(ctx, slugify(name) || 'workspace');
    const workspaceId = await ctx.db.insert('workspaces', { name, slug, createdBy: userId });
    await ctx.db.insert('workspaceMembers', { workspaceId, userId, role: 'owner' });
    return workspaceId;
  },
});

export const ensurePersonal = mutation({
  args: { name: v.optional(v.string()) },
  handler: async (ctx, { name }) => {
    const userId = await requireUserId(ctx);
    const existing = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .first();
    if (existing) return existing.workspaceId;

    const requested = name?.trim();
    const user = await ctx.db.get(userId);
    const userName = user?.name?.trim();
    // The local single user is called "You", and "You's space" reads badly.
    const baseName =
      requested ||
      (localSingleUserEnabled() ? 'My workspace' : null) ||
      (userName ? `${userName}'s space` : null) ||
      'My workspace';
    const slug = await findAvailableWorkspaceSlug(ctx, slugify(baseName) || 'workspace');
    const workspaceId = await ctx.db.insert('workspaces', {
      name: baseName,
      slug,
      createdBy: userId,
    });
    await ctx.db.insert('workspaceMembers', { workspaceId, userId, role: 'owner' });
    await sendUpgradeNotice(ctx);
    return workspaceId;
  },
});

export const getMyRole = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => membershipRole(ctx, workspaceId),
});

export const members = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId);
    const members = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    return Promise.all(
      members.map(async (m) => {
        const user = await ctx.db.get(m.userId);
        return {
          _id: m._id,
          userId: m.userId,
          role: m.role,
          name: user?.name,
          email: user?.email,
          imageUrl: await resolveImageUrl(ctx, user?.image),
        };
      }),
    );
  },
});

export const invite = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    email: v.string(),
    role: v.union(v.literal('editor'), v.literal('viewer')),
  },
  handler: async (ctx, { workspaceId, email, role }) => {
    const member = await requireMembership(ctx, workspaceId, 'owner');
    const token = crypto.randomUUID();
    const inviteId = await ctx.db.insert('workspaceInvites', {
      workspaceId,
      email,
      role,
      invitedBy: member.userId,
      token,
    });
    await ctx.scheduler.runAfter(0, internal.email.sendInviteEmail, { inviteId });

    // In-app notification for invitees who already have an account. Invitees
    // without a user row get the email only — we'll pick them up on signup.
    const existingUser = await ctx.db
      .query('users')
      .withIndex('email', (q) => q.eq('email', email))
      .unique();
    if (existingUser) {
      const workspace = await ctx.db.get(workspaceId);
      const inviter = await ctx.db.get(member.userId);
      const inviterLabel = inviter?.name || inviter?.email || 'Someone';
      await ctx.db.insert('notifications', {
        userId: existingUser._id,
        kind: 'invite',
        title: `${inviterLabel} invited you to ${workspace?.name ?? 'a workspace'}`,
        body: `Role: ${role}`,
        href: `/invite/${token}`,
        read: false,
      });
    }
    return token;
  },
});

export const acceptInvite = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const userId = await requireUserId(ctx);
    const invite = await ctx.db
      .query('workspaceInvites')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    if (!invite) throwAppError('NOT_FOUND', { resource: 'invite' });
    if (invite.acceptedAt) throwAppError('CONFLICT', { resource: 'invite', hint: 'already-used' });

    const existing = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace_user', (q) =>
        q.eq('workspaceId', invite.workspaceId).eq('userId', userId),
      )
      .unique();
    if (!existing) {
      await ctx.db.insert('workspaceMembers', {
        workspaceId: invite.workspaceId,
        userId,
        role: invite.role,
        invitedBy: invite.invitedBy,
      });
    }
    await ctx.db.patch(invite._id, { acceptedAt: Date.now() });
    return invite.workspaceId;
  },
});

export const lookupInvite = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const invite = await ctx.db
      .query('workspaceInvites')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    if (!invite) return null;
    const workspace = await ctx.db.get(invite.workspaceId);
    const inviter = await ctx.db.get(invite.invitedBy);
    return {
      token: invite.token,
      email: invite.email,
      role: invite.role,
      acceptedAt: invite.acceptedAt ?? null,
      workspace: workspace
        ? { _id: workspace._id, name: workspace.name, slug: workspace.slug }
        : null,
      inviter: inviter
        ? { name: inviter.name ?? null, email: inviter.email ?? null }
        : null,
    };
  },
});

export const invitesForMe = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const user = await ctx.db.get(userId);
    if (!user?.email) return [];
    // Only someone who has proved the address sees what was sent to it. On a
    // server without email, anyone can make a password account for any
    // address, so an unproved one must use the invite link itself.
    if (user.emailVerificationTime === undefined) return [];
    const invites = await ctx.db
      .query('workspaceInvites')
      .withIndex('by_email', (q) => q.eq('email', user.email as string))
      .collect();
    const pending = invites.filter((i) => !i.acceptedAt);
    return Promise.all(
      pending.map(async (invite) => {
        const ws = await ctx.db.get(invite.workspaceId);
        const inviter = await ctx.db.get(invite.invitedBy);
        return {
          _id: invite._id,
          token: invite.token,
          role: invite.role,
          workspace: ws ? { _id: ws._id, name: ws.name } : null,
          inviter: inviter
            ? { name: inviter.name ?? null, email: inviter.email ?? null }
            : null,
        };
      }),
    );
  },
});

export const pendingInvites = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    // Reactively subscribed by the Members screen, which every role can open,
    // so degrade rather than throw, per the note on `membershipRole` above. An
    // owner demoted mid-session re-runs this query before React re-renders, and
    // a throw there takes the whole app down through the root error boundary.
    if ((await membershipRole(ctx, workspaceId)) !== 'owner') return [];
    const invites = await ctx.db
      .query('workspaceInvites')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    return invites
      .filter((i) => !i.acceptedAt)
      .map((i) => ({
        _id: i._id,
        email: i.email,
        role: i.role,
        token: i.token,
        createdAt: i._creationTime,
      }));
  },
});

export const revokeInvite = mutation({
  args: { inviteId: v.id('workspaceInvites') },
  handler: async (ctx, { inviteId }) => {
    const invite = await ctx.db.get(inviteId);
    if (!invite) throwAppError('NOT_FOUND', { resource: 'invite' });
    await requireMembership(ctx, invite.workspaceId, 'owner');
    await ctx.db.delete(inviteId);
  },
});

// ---------------------------------------------------------------------------
// Team join link
//
// The reusable counterpart to `invite` above. One link per workspace, no
// expiry, no use cap: anyone who opens it and signs in joins at the role the
// link grants. Owners create, re-role, regenerate and revoke it.
//
// This is not a new class of exposure: `acceptInvite` never compares an
// invite's `email` to the caller, so the per-email token has always been a
// bearer credential too. This link states that openly.
// ---------------------------------------------------------------------------

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 256 bits, same as `workspaceApiTokens.newPlaintextToken`. Entropy is the only
// defence for the unauthenticated `lookupJoinLink` below: every bucket in
// `rateLimits.ts` is user-keyed and needs a mutation/action ctx, so a public
// query cannot be throttled with the existing helper.
function newJoinToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function mintUniqueJoinToken(ctx: MutationCtx): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = newJoinToken();
    const clash = await ctx.db
      .query('workspaceJoinLinks')
      .withIndex('by_token', (q) => q.eq('token', candidate))
      .unique();
    if (!clash) return candidate;
  }
  throwAppError('INTERNAL', { resource: 'join-link', hint: 'token-collision' });
}

const joinRole = v.union(v.literal('editor'), v.literal('viewer'));
type JoinRole = 'editor' | 'viewer';

async function joinLinkFor(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
  role: JoinRole,
): Promise<Doc<'workspaceJoinLinks'> | null> {
  return ctx.db
    .query('workspaceJoinLinks')
    .withIndex('by_workspace_role', (q) =>
      q.eq('workspaceId', workspaceId).eq('role', role),
    )
    .unique();
}

function publicShape(link: Doc<'workspaceJoinLinks'> | null) {
  if (!link) return null;
  return { token: link.token, createdAt: link._creationTime };
}

// Both links in one query. The Members modal always renders both rows, so
// fetching them separately would be two subscriptions for one panel.
export const joinLinks = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId, 'owner');
    const [editor, viewer] = await Promise.all([
      joinLinkFor(ctx, workspaceId, 'editor'),
      joinLinkFor(ctx, workspaceId, 'viewer'),
    ]);
    return { editor: publicShape(editor), viewer: publicShape(viewer) };
  },
});

// Serves both "create" and "refresh", which are the same operation, and
// refreshing deliberately burns the previous token for that role. Scoped to
// one role, so refreshing the editor link leaves the viewer link alone.
export const createJoinLink = mutation({
  args: { workspaceId: v.id('workspaces'), role: joinRole },
  handler: async (ctx, { workspaceId, role }) => {
    const member = await requireMembership(ctx, workspaceId, 'owner');
    const existing = await joinLinkFor(ctx, workspaceId, role);
    if (existing) await ctx.db.delete(existing._id);
    const token = await mintUniqueJoinToken(ctx);
    await ctx.db.insert('workspaceJoinLinks', {
      workspaceId,
      token,
      role,
      createdBy: member.userId,
    });
    return token;
  },
});

// Revoking kills that one link. The other role's link is untouched, and
// everyone who already joined stays a member at the role they joined with.
export const revokeJoinLink = mutation({
  args: { workspaceId: v.id('workspaces'), role: joinRole },
  handler: async (ctx, { workspaceId, role }) => {
    await requireMembership(ctx, workspaceId, 'owner');
    const link = await joinLinkFor(ctx, workspaceId, role);
    if (!link) throwAppError('NOT_FOUND', { resource: 'join-link' });
    await ctx.db.delete(link._id);
  },
});

// Public and unauthenticated, because a signed-out visitor needs to see what
// they're joining before they sign in. Returns the workspace name and the role
// and nothing else: not the slug (a stable public identifier), not the workspace
// id (`redeemJoinLink` returns that after auth), not the creator's name or
// email. `lookupInvite` does return the inviter's email, but that link is
// one-shot and emailed to one person; this one may sit in a public channel
// indefinitely.
//
// Unknown and revoked tokens both return `null`, mirroring the deliberate
// posture of `workspaceApiTokens.resolveBearerToken`.
export const lookupJoinLink = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    // The empty-string trap `play.ts:27` documents: never let '' act as a
    // wildcard against an index.
    if (!token) return null;
    const link = await ctx.db
      .query('workspaceJoinLinks')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    if (!link) return null;
    // Fail closed. The cascade should make this unreachable.
    const workspace = await ctx.db.get(link.workspaceId);
    if (!workspace) return null;
    return { workspaceName: workspace.name, role: link.role };
  },
});

export const redeemJoinLink = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const userId = await requireUserId(ctx);
    const link = await ctx.db
      .query('workspaceJoinLinks')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    if (!link) throwAppError('NOT_FOUND', { resource: 'join-link' });

    // Already a member: opening the link again just lands them in the
    // workspace. Don't touch their role, don't double-count the join.
    const existing = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace_user', (q) =>
        q.eq('workspaceId', link.workspaceId).eq('userId', userId),
      )
      .unique();
    if (existing) return link.workspaceId;

    await ctx.db.insert('workspaceMembers', {
      workspaceId: link.workspaceId,
      userId,
      role: link.role,
      invitedBy: link.createdBy,
    });
    return link.workspaceId;
  },
});

export const rename = mutation({
  args: { workspaceId: v.id('workspaces'), name: v.string() },
  handler: async (ctx, { workspaceId, name }) => {
    await requireMembership(ctx, workspaceId, 'owner');
    const trimmed = name.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'workspace', hint: 'name-empty' });
    const currentSlug = (await ctx.db.get(workspaceId))?.slug;
    const base = slugify(trimmed) || 'workspace';
    let slug = currentSlug ?? base;
    if (!currentSlug || !currentSlug.startsWith(base)) {
      slug = await findAvailableWorkspaceSlug(ctx, base);
    }
    await ctx.db.patch(workspaceId, { name: trimmed, slug });
  },
});

/**
 * Workspace-wide defaults for the canvas Group / Flex Group / Text actions.
 * Returns the component tagNames (or null) a project inherits when it hasn't set
 * its own override. Any member can read.
 */
export const getGroupDefaults = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId);
    const ws = await ctx.db.get(workspaceId);
    return {
      groupComponent: ws?.groupComponent ?? null,
      flexGroupComponent: ws?.flexGroupComponent ?? null,
      textComponent: ws?.textComponent ?? null,
    };
  },
});

/**
 * Sets (or clears, via empty string) the workspace-wide Group / Flex Group /
 * Text component defaults. Only the supplied keys are patched; an empty string
 * clears a default back to "use the built-in `<div>` / `<p>`". These are plain
 * columns and do not touch the DS-YAML validation stack.
 */
export const setGroupDefaults = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    groupComponent: v.optional(v.string()),
    flexGroupComponent: v.optional(v.string()),
    textComponent: v.optional(v.string()),
  },
  handler: async (ctx, { workspaceId, groupComponent, flexGroupComponent, textComponent }) => {
    await requireMembership(ctx, workspaceId, 'editor');
    const patch: Partial<Doc<'workspaces'>> = {};
    if (groupComponent !== undefined) patch.groupComponent = groupComponent.trim() || undefined;
    if (flexGroupComponent !== undefined) patch.flexGroupComponent = flexGroupComponent.trim() || undefined;
    if (textComponent !== undefined) patch.textComponent = textComponent.trim() || undefined;
    if (Object.keys(patch).length > 0) await ctx.db.patch(workspaceId, patch);
  },
});

export const removeMember = mutation({
  args: { memberId: v.id('workspaceMembers') },
  handler: async (ctx, { memberId }) => {
    const target = await ctx.db.get(memberId);
    if (!target) throwAppError('NOT_FOUND', { resource: 'member' });
    const actor = await requireMembership(ctx, target.workspaceId, 'owner');
    if (target._id === actor._id) {
      throwAppError('CONFLICT', { resource: 'member', hint: 'self-remove' });
    }
    if (target.role === 'owner') {
      const owners = await ctx.db
        .query('workspaceMembers')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', target.workspaceId))
        .collect();
      const otherOwners = owners.filter(
        (m) => m.role === 'owner' && m._id !== target._id,
      );
      if (otherOwners.length === 0) {
        throwAppError('CONFLICT', { resource: 'member', hint: 'only-owner' });
      }
    }
    await ctx.db.delete(memberId);
  },
});

export const changeMemberRole = mutation({
  args: {
    memberId: v.id('workspaceMembers'),
    role: v.union(v.literal('owner'), v.literal('editor'), v.literal('viewer')),
  },
  handler: async (ctx, { memberId, role }) => {
    const target = await ctx.db.get(memberId);
    if (!target) throwAppError('NOT_FOUND', { resource: 'member' });
    await requireMembership(ctx, target.workspaceId, 'owner');
    if (target.role === 'owner' && role !== 'owner') {
      const owners = await ctx.db
        .query('workspaceMembers')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', target.workspaceId))
        .collect();
      const otherOwners = owners.filter(
        (m) => m.role === 'owner' && m._id !== target._id,
      );
      if (otherOwners.length === 0) {
        throwAppError('CONFLICT', { resource: 'member', hint: 'only-owner-demote' });
      }
    }
    await ctx.db.patch(memberId, { role });
  },
});

export const leave = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    const member = await requireMembership(ctx, workspaceId);
    if (member.role === 'owner') {
      const owners = await ctx.db
        .query('workspaceMembers')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
        .collect();
      const otherOwners = owners.filter(
        (m) => m.role === 'owner' && m._id !== member._id,
      );
      if (otherOwners.length === 0) {
        throwAppError('CONFLICT', { resource: 'workspace', hint: 'only-owner-leave' });
      }
    }
    await ctx.db.delete(member._id);
  },
});

export const remove = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId, 'owner');
    await cascadeDeleteWorkspace(ctx, workspaceId);
  },
});

// Shared cascade used by both `workspaces.remove` (owner-initiated) and
// `users.deleteAccount` (when the user is the sole owner of a workspace).
// Deletes projects, design systems, invites, and memberships before dropping
// the workspace itself. Storage blobs backing design-system bundles are left
// behind, matching the pre-existing behavior, with storage GC as a separate
// concern.
//
// Both loops route through the real per-row deleters rather than listing tables
// again. A hand-rolled copy of the project table list drifted here once,
// dropping `yjsUpdates` and `presence` but not `attendance`, `projectSnapshots`
// or `projectImages`, which leaked two sets of storage blobs with nothing left
// to reference them. The design-system loop
// had the same shape and leaked `designSystemBodies` once the bodies moved to a
// side table. `deleteAccount` shares this path, so the leak applied to account
// deletion too.
//
// `yjsUpdateBodies` is not deleted inline here: `deleteProjectCascade` drops
// metadata rows immediately and schedules `yjsLogSweep.sweepProject` to reclaim
// the body blobs in batches.
export async function cascadeDeleteWorkspace(
  ctx: MutationCtx,
  workspaceId: Id<'workspaces'>,
) {
  // includes-trash: Trash still uses these.
  const projects = await ctx.db
    .query('projects')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect();
  for (const project of projects) {
    await deleteProjectCascade(ctx, project._id, { tellSync: false });
  }

  const designSystems = await ctx.db
    .query('designSystems')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect();
  for (const ds of designSystems) {
    await deleteShotsFor(ctx, ds._id);
    await deleteDesignSystemBody(ctx, ds._id);
    await deleteDesignSystemBundleBlobs(ctx, ds);
    await deleteMemberBuildFailures(ctx, ds._id);
    for (const p of await ctx.db
      .query('personalDevServers')
      .withIndex('by_design_system_user', (q) => q.eq('designSystemId', ds._id))
      .collect()) {
      await ctx.db.delete(p._id);
    }
    await ctx.db.delete(ds._id);
  }

  for (const token of await ctx.db
    .query('workspaceApiTokens')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect()) {
    await ctx.db.delete(token._id);
  }

  for (const att of await ctx.db
    .query('workspaceAttendance')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect()) {
    await ctx.db.delete(att._id);
  }

  const invites = await ctx.db
    .query('workspaceInvites')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect();
  for (const invite of invites) await ctx.db.delete(invite._id);

  const joinLinks = await ctx.db
    .query('workspaceJoinLinks')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect();
  for (const link of joinLinks) await ctx.db.delete(link._id);

  const members = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
    .collect();
  for (const member of members) await ctx.db.delete(member._id);

  for (const table of ['trashBatches', 'deletedProjects'] as const) {
    const rows = await ctx.db
      .query(table)
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    for (const r of rows) await ctx.db.delete(r._id);
  }

  await ctx.db.delete(workspaceId);

  // Agent runs and their transcripts, in bounded batches after the workspace
  // itself. A run the worker still holds is cancelled first and deleted once
  // it has ended (see `runSweep.ts`).
  await ctx.scheduler.runAfter(0, internal.runSweep.sweepWorkspace, { workspaceId });
}
