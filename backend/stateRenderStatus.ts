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
});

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
      runtimeError: runtimeError ?? undefined,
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
 * Daemon-only parse-error writer. The daemon's Layer 1 check
 * (`state_status::validate_state`) runs a Babel parse + DS-scope identifier
 * scan whenever a state JSX file changes on disk; the result goes into the
 * project's `_status.md` and, via this mutation, into `stateRenderStatus`
 * so the CLI's `project errors --wait` can poll it.
 *
 * Why a separate mutation rather than `report` with a `source` arg: the
 * daemon writes only the `parseError` slot. It must not touch any
 * `runtimeError` a browser put there milliseconds earlier, because the
 * browser's react-live catch is the only signal that a state actually
 * rendered (parse-clean and runtime-clean are different guarantees). So the
 * upsert here patches `parseError` + `source: 'daemon'` while preserving
 * `runtimeError` on the existing row. Pair with `clear` (or pass
 * `parseError: null` here) to drop daemon-owned errors when the state
 * starts parsing again.
 *
 * Membership stays at editor level. Bypasses `assertWorkspaceWritable`
 * for the same reason `report` does: agents need to see regressions on
 * read-only workspaces.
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
 * Service-token-authed writer for the journey-worker's post-flight render
 * harness. Lands the same kind of row a browser would after react-live
 * caught the error, but it's signed by an agent run instead of a logged-in
 * editor. `source: 'agent'` tags the row so a later browser report (real
 * canvas render) doesn't accidentally clobber the agent's reading, and
 * vice versa.
 *
 * Membership lookup is replaced by a service-token scope check, since the
 * worker is trusted infra. `reportedBy` is sourced from the journey-import
 * run's stored userId rather than a caller-passed value, so a compromised
 * service token cannot impersonate an arbitrary user.
 *
 * Why a dedicated mutation rather than extending `report`: `report`
 * branches on `requireMembership`, which wants an authenticated user
 * identity in `ctx.auth`. Threading a service-token bypass through that
 * function would mean two unrelated auth modes on one entry point, with
 * the rate-limiter sitting in the middle. Separate endpoint reads
 * cleaner and keeps the existing browser/daemon paths untouched.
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
      runtimeError: runtimeError ?? undefined,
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
 * List render-status rows for a project. Daemon polls this; frontend
 * doesn't (it has the local error stores already). `sinceMs` is an
 * optional `_creationTime` lower bound for cheap incremental polls;
 * the daemon's first poll passes nothing.
 *
 * Intentionally presence-free: it reads only the project doc + the
 * rarely-changing `stateRenderStatus` rows, so Backend can serve repeated
 * daemon polls from its result cache. (The `presence` table is rewritten
 * ~1×/sec per active user, so reading it here would bust the cache on
 * every poll.) The `hasFreshPresence` field is retained for wire-shape
 * stability but is always `false`; the daemon now sources presence
 * freshness from a separate, slow-cadence `presence:freshnessForProject`
 * poll.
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

    // `hasFreshPresence` is retained for wire compatibility but is always
    // `false` here: the result is only cacheable while the churny
    // `presence` table stays out of this query's read-set. The daemon
    // reads presence freshness via `presence:freshnessForProject`.
    return { rows, hasFreshPresence: false };
  },
});
