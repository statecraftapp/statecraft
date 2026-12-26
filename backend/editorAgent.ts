// Backend for the in-editor Claude chat panel. The agent loop itself runs in
// the browser (it must, because its tools mutate the active project's yjs doc
// via ProjectContext); this module only provides:
//
//   1. The streaming Anthropic proxy's server-side gate and key resolution
//      (`_gateEditorChat`, `_resolveEditorKey`). The httpAction
//      `/api/editor-agent/stream` (backend/http.ts) wires them together.
//   2. The chat-context query the panel reads to render its empty state
//      (`getEditorChatContext`).
//   3. Per-project, per-thread transcript persistence: thread CRUD
//      (`listThreads` / `createThread` / `renameThread` / `deleteThread`)
//      plus message read/append (`listMessages` / `appendMessage`) so the
//      multiple chats per project, and their restore checkpoints, survive a
//      reload. `adoptLegacy` lazily migrates pre-threads single-chat rows.
//
// The Anthropic API key is never returned to the browser: `_resolveEditorKey`
// runs only inside the httpAction's server scope. A user's own key wins; the
// deployment's ANTHROPIC_API_KEY, if the operator set one, is the fallback.

import { v } from '../server/runtime/values';
import {
  internalAction,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { auth } from './auth';
import { throwAppError } from './lib/appErrors';
import { requireMembershipForUser } from './workspaces';
import { getLiveProject } from './lib/liveProject';
import { serverLlmSummary } from './serverSetup';
import {
  resolveUserByoLlmConfig,
  type LlmProviderName,
  type ResolvedLlmConfig,
} from './lib/llmProvider';

// -----------------------------------------------------------------------------
// Shared: resolve the project's workspace + assert the authed user is a member.
// Used by the persistence functions (a chat thread is anchored to a project,
// but membership is enforced at the workspace level like everything else).
// -----------------------------------------------------------------------------

async function requireProjectMembership(
  ctx: MutationCtx | QueryCtx,
  projectId: Id<'projects'>,
): Promise<{ userId: Id<'users'>; workspaceId: Id<'workspaces'> }> {
  const userId = await auth.getUserId(ctx);
  if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
  const project = await getLiveProject(ctx, projectId);
  if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
  const member = await ctx.db
    .query('workspaceMembers')
    .withIndex('by_workspace_user', (q) =>
      q.eq('workspaceId', project.workspaceId).eq('userId', userId),
    )
    .unique();
  if (!member) throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'project' });
  return { userId, workspaceId: project.workspaceId };
}

// A thread is anchored to a project; load it to recover the projectId, then
// enforce membership at that project's workspace (same gate as everything
// else). Returns the thread row so callers can read `projectId` without a
// second `ctx.db.get`.
async function requireThreadMembership(
  ctx: MutationCtx | QueryCtx,
  threadId: Id<'editorAgentThreads'>,
): Promise<{
  thread: Doc<'editorAgentThreads'>;
  userId: Id<'users'>;
  workspaceId: Id<'workspaces'>;
}> {
  const thread = await ctx.db.get(threadId);
  if (!thread) throwAppError('NOT_FOUND', { resource: 'thread' });
  const { userId, workspaceId } = await requireProjectMembership(
    ctx,
    thread.projectId,
  );
  return { thread, userId, workspaceId };
}

// -----------------------------------------------------------------------------
// Proxy gates + key resolution (called from the httpAction; auth propagates
// through ctx.runQuery / ctx.runAction).
// -----------------------------------------------------------------------------

// Auth + membership gate. Throws an AppError the httpAction maps to an HTTP
// status. The chat mutates the canvas, so the caller must be able to edit.
export const _gateEditorChat = internalQuery({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }): Promise<{ userId: Id<'users'> }> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    await requireMembershipForUser(ctx, workspaceId, userId, 'editor');
    return { userId };
  },
});

// Resolve the LLM config for an editor chat turn: the user's BYO config (if
// set, including keyless Ollama/custom), else the server's configured provider.
export const _resolveEditorKey = internalAction({
  args: { userId: v.id('users') },
  handler: async (
    ctx,
    { userId },
  ): Promise<{ apiKey: string | null; byoKey: boolean }> => {
    const cfg = await ctx.runAction(
      internal.agentKeys.getLlmConfigForUser,
      { userId },
    );
    return { apiKey: cfg.apiKey || null, byoKey: cfg.byoKey };
  },
});

export const _resolveEditorLlmConfig = internalAction({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }): Promise<ResolvedLlmConfig> => {
    return ctx.runAction(internal.agentKeys.getLlmConfigForUser, { userId });
  },
});

// -----------------------------------------------------------------------------
// Chat-context query for the panel's empty state: whether a provider/key is
// available, so the UI can decide between "ready" and "add a key".
// -----------------------------------------------------------------------------

export const getEditorChatContext = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (
    ctx,
    { workspaceId },
  ): Promise<{
    keyInfo: { hasKey: boolean; last4: string | null };
    // Whether the deployment has any server LLM provider configured. When
    // false and the user has no personal provider config, chat is unavailable.
    platformKeyConfigured: boolean;
    activeProvider: LlmProviderName;
    activeModel: string;
  }> => {
    const serverLlm = serverLlmSummary();
    const userId = await auth.getUserId(ctx);
    if (!userId) {
      return {
        keyInfo: { hasKey: false, last4: null },
        platformKeyConfigured: serverLlm.configured,
        activeProvider: serverLlm.provider,
        activeModel: serverLlm.model,
      };
    }
    // Touch workspaceId for membership symmetry with the rest of the app,
    // but don't throw: the panel renders read-only context even for a
    // viewer. (The proxy enforces the hard gate.)
    void workspaceId;
    const keyRow = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (keyRow) {
      const resolved = resolveUserByoLlmConfig({
        provider: keyRow.provider,
        apiKey: keyRow.ciphertext && keyRow.iv ? 'placeholder' : '',
        model: keyRow.model,
        baseUrl: keyRow.baseUrl,
      });
      return {
        keyInfo: { hasKey: resolved.configured, last4: keyRow.last4 ?? null },
        platformKeyConfigured: serverLlm.configured,
        activeProvider: resolved.provider,
        activeModel: resolved.model,
      };
    }
    return {
      keyInfo: { hasKey: false, last4: null },
      platformKeyConfigured: serverLlm.configured,
      activeProvider: serverLlm.provider,
      activeModel: serverLlm.model,
    };
  },
});

// -----------------------------------------------------------------------------
// Thread + transcript persistence (per project, multiple chats per project).
// `blocks` / `checkpoint` are opaque JSON strings owned by the frontend
// (src/agent/*). The backend enforces membership + ordering and owns thread
// rows (title / recency). A non-member read returns an empty shape rather than
// throwing, because the panel renders read-only context for viewers. The
// streaming proxy is the hard gate.
// -----------------------------------------------------------------------------

// Best-effort title from a message's serialized `blocks`: the first text
// block, whitespace-collapsed and truncated. Mirrors the client's derivation
// so adopted legacy threads read the same as freshly-created ones.
function deriveTitleFromBlocks(blocksJson: string): string {
  try {
    const parsed = JSON.parse(blocksJson);
    if (Array.isArray(parsed)) {
      for (const b of parsed) {
        if (b && b.type === 'text' && typeof b.text === 'string') {
          const t = b.text.replace(/\s+/g, ' ').trim();
          if (t) return t.slice(0, 40);
        }
      }
    }
  } catch {
    /* non-JSON */
  }
  return 'Chat';
}

// List a project's chat threads (most-recently-updated first) plus a count of
// pre-threads "legacy" messages so the client can fire `adoptLegacy` once.
export const listThreads = query({
  args: { projectId: v.id('projects') },
  handler: async (
    ctx,
    { projectId },
  ): Promise<{
    threads: Array<{
      id: Id<'editorAgentThreads'>;
      title: string;
      createdAt: number;
      updatedAt: number;
    }>;
    legacyCount: number;
  }> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return { threads: [], legacyCount: 0 };
    const project = await getLiveProject(ctx, projectId);
    if (!project) return { threads: [], legacyCount: 0 };
    const member = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace_user', (q) =>
        q.eq('workspaceId', project.workspaceId).eq('userId', userId),
      )
      .unique();
    if (!member) return { threads: [], legacyCount: 0 };

    const threadRows = await ctx.db
      .query('editorAgentThreads')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .order('desc')
      .collect();

    // Per-project message volume is small; collect + count null-threadId rows.
    const messageRows = await ctx.db
      .query('editorAgentMessages')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    const legacyCount = messageRows.filter(
      (r) => r.threadId === undefined,
    ).length;

    return {
      threads: threadRows.map((t) => ({
        id: t._id,
        title: t.title,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
      legacyCount,
    };
  },
});

// Read a single thread's transcript. Same row shape the panel hydrated from
// before threads, so the client mapper is reused verbatim.
export const listMessages = query({
  args: { threadId: v.id('editorAgentThreads') },
  handler: async (ctx, { threadId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const thread = await ctx.db.get(threadId);
    if (!thread) return [];
    const project = await getLiveProject(ctx, thread.projectId);
    if (!project) return [];
    const member = await ctx.db
      .query('workspaceMembers')
      .withIndex('by_workspace_user', (q) =>
        q.eq('workspaceId', project.workspaceId).eq('userId', userId),
      )
      .unique();
    if (!member) return [];
    const rows = await ctx.db
      .query('editorAgentMessages')
      .withIndex('by_thread', (q) => q.eq('threadId', threadId))
      .collect();
    return rows.map((r) => ({
      id: r._id,
      role: r.role,
      blocks: r.blocks,
      checkpoint: r.checkpoint ?? null,
      createdAt: r.createdAt,
    }));
  },
});

export const createThread = mutation({
  args: { projectId: v.id('projects'), title: v.string() },
  handler: async (ctx, { projectId, title }) => {
    const { userId } = await requireProjectMembership(ctx, projectId);
    const now = Date.now();
    const id = await ctx.db.insert('editorAgentThreads', {
      projectId,
      userId,
      title: title.slice(0, 80) || 'New chat',
      createdAt: now,
      updatedAt: now,
    });
    return { id };
  },
});

export const renameThread = mutation({
  args: { threadId: v.id('editorAgentThreads'), title: v.string() },
  handler: async (ctx, { threadId, title }) => {
    await requireThreadMembership(ctx, threadId);
    // Deliberately does not bump `updatedAt`, because renaming shouldn't
    // reorder the list under the user's cursor.
    await ctx.db.patch(threadId, { title: title.slice(0, 80) || 'New chat' });
  },
});

export const deleteThread = mutation({
  args: { threadId: v.id('editorAgentThreads') },
  handler: async (ctx, { threadId }) => {
    await requireThreadMembership(ctx, threadId);
    const rows = await ctx.db
      .query('editorAgentMessages')
      .withIndex('by_thread', (q) => q.eq('threadId', threadId))
      .collect();
    for (const r of rows) await ctx.db.delete(r._id);
    await ctx.db.delete(threadId);
    return { ok: true };
  },
});

export const appendMessage = mutation({
  args: {
    threadId: v.id('editorAgentThreads'),
    role: v.union(v.literal('user'), v.literal('assistant'), v.literal('tool')),
    blocks: v.string(),
    checkpoint: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { thread, userId } = await requireThreadMembership(ctx, args.threadId);
    const now = Date.now();
    const id = await ctx.db.insert('editorAgentMessages', {
      projectId: thread.projectId,
      threadId: args.threadId,
      userId,
      role: args.role,
      blocks: args.blocks,
      checkpoint: args.checkpoint,
      createdAt: now,
    });
    // Float the thread to the top of the list on every turn (ChatGPT-style).
    await ctx.db.patch(args.threadId, { updatedAt: now });
    return { id };
  },
});

// Lazy, idempotent migration of pre-threads single-chat messages. Wraps every
// null-`threadId` message of a project into one thread (titled from the
// earliest message). A second call finds no null-`threadId` rows and no-ops,
// so concurrent tabs are safe.
export const adoptLegacy = mutation({
  args: { projectId: v.id('projects') },
  handler: async (
    ctx,
    { projectId },
  ): Promise<
    { adopted: false } | { adopted: true; threadId: Id<'editorAgentThreads'> }
  > => {
    const { userId } = await requireProjectMembership(ctx, projectId);
    const rows = await ctx.db
      .query('editorAgentMessages')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    const legacy = rows
      .filter((r) => r.threadId === undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (legacy.length === 0) return { adopted: false };

    const earliest = legacy[0];
    const latest = legacy[legacy.length - 1];
    const threadId = await ctx.db.insert('editorAgentThreads', {
      projectId,
      userId,
      title: deriveTitleFromBlocks(earliest.blocks),
      createdAt: earliest.createdAt,
      updatedAt: latest.createdAt,
    });
    for (const r of legacy) await ctx.db.patch(r._id, { threadId });
    return { adopted: true, threadId };
  },
});
