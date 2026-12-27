import { v } from '../server/runtime/values';
import { mutation, query } from './_generated/server';
import { requireMembership } from './workspaces';
import { requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { getLiveProject } from './lib/liveProject';

/**
 * Per-(project, state) render-status row. Written by browsers when react-live
 * throws (or local Babel parse fails); read by the daemon to merge into the
 * project's `_status.md`. See `schema.ts:stateRenderStatus` for the data model.
 *
 * Membership is enforced at editor level on writes (a viewer's browser
 * shouldn't spray status writes for a workspace they can't edit) and viewer
 * level on the daemon's read.
 */

const PARSE_ERROR_SHAPE = v.object({
  message: v.string(),
  line: v.optional(v.number()),
  column: v.optional(v.number()),
});

const RUNTIME_ERROR_SHAPE = v.object({
  message: v.string(),
  hintTitle: v.optional(v.string()),
  hintSuggestion: v.optional(v.string()),
  offendingComponent: v.optional(v.string()),
  stack: v.optional(v.string()),
  componentStack: v.optional(v.string()),
});

const MAX_STACK_LINES = 20;
const MAX_STACK_CHARS = 3072;
const MAX_COMPONENT_STACK_LINES = 15;
const MAX_COMPONENT_STACK_CHARS = 1536;

const URL_QUERY_RE = /((?:\b(?:https?:\/\/|blob:https?:\/\/)|(?<![\w])\/)[^\s):?#]+)\?[^\s):]+/g;

function truncateField(raw: string | undefined, maxLines: number, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const sanitized = trimmed.replace(URL_QUERY_RE, '$1');
  const lines = sanitized.split(/\r?\n/).slice(0, maxLines);
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : joined.slice(0, maxChars - 1) + '…';
}

function normalizeRuntimeError<
  T extends {
    message: string;
    hintTitle?: string;
    hintSuggestion?: string;
    offendingComponent?: string;
    stack?: string;
    componentStack?: string;
  },
>(err: T | null): T | undefined {
  if (!err) return undefined;
  const stack = truncateField(err.stack, MAX_STACK_LINES, MAX_STACK_CHARS);
  const componentStack = truncateField(
    err.componentStack,
    MAX_COMPONENT_STACK_LINES,
    MAX_COMPONENT_STACK_CHARS,
  );
  return {
    ...err,
    stack,
    componentStack,
  };
}

/**
 * Upsert the render status for a single (project, state). Pass `null` for
 * either error field to clear it; if both are null, the row is deleted
 * outright (deleting is the canonical "this state is currently clean"
 * signal, and the daemon distinguishes "no row + presence fresh" from "no
 * row + presence stale" using the presence table).
 *
 * Bypasses `assertWorkspaceWritable` deliberately: a workspace that has
 * dropped to read-only after a paid trial still wants render-status
 * visibility for the agent loop. The mutation is idempotent and bounded
 * (one row per state) so it's safe to keep enabled there.
 */
export const report = mutation({
  args: {
    projectId: v.id('projects'),
    stateId: v.string(),
    parseError: v.union(PARSE_ERROR_SHAPE, v.null()),
    runtimeError: v.union(RUNTIME_ERROR_SHAPE, v.null()),
    clientVersion: v.string(),
  },
  handler: async (ctx, { projectId, stateId, parseError, runtimeError, clientVersion }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return;
    const member = await requireMembership(ctx, project.workspaceId, 'editor');

    const existing = await ctx.db
      .query('stateRenderStatus')
      .withIndex('by_project_state', (q) =>
        q.eq('projectId', projectId).eq('stateId', stateId),
      )
      .unique();

    const bothNull = parseError === null && runtimeError === null;
    if (bothNull) {
      if (existing) await ctx.db.delete(existing._id);
      return;
    }

    const patch = {
      parseError: parseError ?? undefined,
      runtimeError: normalizeRuntimeError(runtimeError),
      reportedAt: Date.now(),
      reportedBy: member.userId,
      clientVersion,
      source: 'browser' as const,
    };

    if (existing) {
      await ctx.db.patch(existing._id, patch);
    } else {
      await ctx.db.insert('stateRenderStatus', { projectId, stateId, ...patch });
    }
  },
});

/**
 * Daemon-only parse-error writer (`state_status::validate_state`). Patches only
 * `parseError` + `source: 'daemon'` while preserving any browser-written
 * `runtimeError` (parse-clean and runtime-clean are independent signals).
 * Editor membership; bypasses `assertWorkspaceWritable` like `report`.
 */
export const reportParse = mutation({
  args: {
    projectId: v.id('projects'),
    stateId: v.string(),
    parseError: v.union(PARSE_ERROR_SHAPE, v.null()),
    clientVersion: v.string(),
  },
  handler: async (ctx, { projectId, stateId, parseError, clientVersion }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return;
    const member = await requireMembership(ctx, project.workspaceId, 'editor');

    const existing = await ctx.db
      .query('stateRenderStatus')
      .withIndex('by_project_state', (q) =>
        q.eq('projectId', projectId).eq('stateId', stateId),
      )
      .unique();

    if (parseError === null) {
      // Daemon says state parses clean. If a browser-written runtime
      // error is still in the row, keep it; the daemon clears only the
      // parse slot. If both slots would be empty, delete the row.
      if (!existing) return;
      if (!existing.runtimeError) {
        await ctx.db.delete(existing._id);
        return;
      }
      await ctx.db.patch(existing._id, {
        parseError: undefined,
        reportedAt: Date.now(),
        reportedBy: member.userId,
        clientVersion,
        source: 'daemon',
      });
      return;
    }

    const patch = {
      parseError,
      reportedAt: Date.now(),
      reportedBy: member.userId,
      clientVersion,
      source: 'daemon' as const,
    };

    if (existing) {
      // Preserve any browser-written runtimeError. The daemon owns parse,
      // the browser owns runtime.
      await ctx.db.patch(existing._id, patch);
    } else {
      await ctx.db.insert('stateRenderStatus', {
        projectId,
        stateId,
        ...patch,
      });
    }
  },
});

/**
 * Service-token-authed render-status writer for the journey-worker's
 * post-flight harness (`source: 'agent'`). Kept separate from `report` to avoid
 * mixing user-session auth and service-token auth. `reportedBy` is taken from
 * `run.userId` rather than caller input so a token cannot impersonate users.
 */
export const reportFromAgent = mutation({
  args: {
    serviceToken: v.string(),
    // Any run kind; the run supplies the workspace and the reporting user.
    runId: v.id('runs'),
    projectId: v.id('projects'),
    stateId: v.string(),
    parseError: v.union(PARSE_ERROR_SHAPE, v.null()),
    runtimeError: v.union(RUNTIME_ERROR_SHAPE, v.null()),
    clientVersion: v.string(),
  },
  handler: async (
    ctx,
    { serviceToken, runId, projectId, stateId, parseError, runtimeError, clientVersion },
  ) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');

    const run = await ctx.db.get(runId);
    if (!run) throwAppError('NOT_FOUND', { resource: 'state-render-run' });
    const project = await getLiveProject(ctx, projectId);
    if (!project) return;
    if (project.workspaceId !== run.workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'project' });
    }

    const existing = await ctx.db
      .query('stateRenderStatus')
      .withIndex('by_project_state', (q) =>
        q.eq('projectId', projectId).eq('stateId', stateId),
      )
      .unique();

    const bothNull = parseError === null && runtimeError === null;
    if (bothNull) {
      if (existing) await ctx.db.delete(existing._id);
      return;
    }

    const patch = {
      parseError: parseError ?? undefined,
      runtimeError: normalizeRuntimeError(runtimeError),
      reportedAt: Date.now(),
      reportedBy: run.userId,
      clientVersion,
      source: 'agent' as const,
    };

    if (existing) {
      await ctx.db.patch(existing._id, patch);
    } else {
      await ctx.db.insert('stateRenderStatus', { projectId, stateId, ...patch });
    }
  },
});

/**
 * Explicit clear, equivalent to calling `report` with both error fields
 * null. Provided as a separate endpoint so the frontend can use it without
 * synthesising null payloads (and so the intent reads clearly in logs).
 */
export const clear = mutation({
  args: { projectId: v.id('projects'), stateId: v.string() },
  handler: async (ctx, { projectId, stateId }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return;
    await requireMembership(ctx, project.workspaceId, 'editor');
    const existing = await ctx.db
      .query('stateRenderStatus')
      .withIndex('by_project_state', (q) =>
        q.eq('projectId', projectId).eq('stateId', stateId),
      )
      .unique();
    if (existing) await ctx.db.delete(existing._id);
  },
});

/**
 * List render-status rows for a project (polled by the daemon; optional
 * `sinceMs` lower bound). Intentionally omits `presence` so repeated polls stay
 * cacheable; `hasFreshPresence` is kept as `false` for wire compatibility
 * (the daemon polls `presence:freshnessForProject` separately).
 */
export const listForProject = query({
  args: {
    projectId: v.id('projects'),
    sinceMs: v.optional(v.number()),
  },
  handler: async (ctx, { projectId, sinceMs }) => {
    const project = await getLiveProject(ctx, projectId);
    if (!project) return { rows: [], hasFreshPresence: false };
    await requireMembership(ctx, project.workspaceId);

    const rowsRaw = await ctx.db
      .query('stateRenderStatus')
      .withIndex('by_project', (q) => q.eq('projectId', projectId))
      .collect();
    const rows = rowsRaw
      .filter((r) => sinceMs === undefined || r.reportedAt >= sinceMs)
      .map((r) => ({
        stateId: r.stateId,
        parseError: r.parseError,
        runtimeError: r.runtimeError,
        reportedAt: r.reportedAt,
        source: r.source ?? 'browser',
      }));

    return { rows, hasFreshPresence: false };
  },
});
