// The design-system health check on a team server.
//
// The health check validates every design system's YAML again on a schedule,
// so a package yank or a CDN outage shows up in its status. In Local mode the
// desktop daemon runs it. On a team server the server's worker runs it once
// for everyone, through these two functions, so members' daemons do not each
// run it and overwrite each other's results.

import { v } from '../server/runtime/values';
import { paginationOptsValidator } from '../server/runtime/server';
import { mutation, query } from './_generated/server';
import { normalizeBearer, peekServiceToken, requireServiceToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { isLocalMode } from './lib/operatorLimits';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { designSystemStatusValidator, yamlIsLiveSource } from './designSystems';
import { cleanStatus } from './lib/buildFailure';

const SCOPE = 'journey:run';

/**
 * One page of the design systems the health check covers, with their YAML.
 * Built-in templates are left out because their YAML is reset on every
 * workspace load. Design systems made for a PR review are left out too.
 */
export const listForHealthCheck = query({
  args: { serviceToken: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { serviceToken, paginationOpts }) => {
    const token = await peekServiceToken(ctx, normalizeBearer(serviceToken));
    if (!token || !token.scopes.includes(SCOPE)) {
      throwAppError('TOKEN_INVALID', { hint: 'unknown' });
    }
    const result = await ctx.db.query('designSystems').paginate(paginationOpts);
    const page = [];
    for (const row of result.page) {
      if (row.builtinKey !== undefined || row.prReviewRunId !== undefined) continue;
      const { yaml } = await readDesignSystemBody(ctx, row);
      page.push({
        _id: row._id,
        yaml,
        previousOk: row.status?.ok ?? null,
        live: yamlIsLiveSource(yaml),
        hasPublishedBundle: row.publishedBundle !== undefined,
      });
    }
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

/**
 * Write a health-check status. Does nothing in Local mode, where the daemon
 * owns the health check, or when the row already holds a newer status.
 */
export const recordHealthStatus = mutation({
  args: {
    serviceToken: v.string(),
    designSystemId: v.id('designSystems'),
    status: designSystemStatusValidator,
  },
  handler: async (ctx, { serviceToken, designSystemId, status }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), SCOPE);
    if (isLocalMode()) return;
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    if (row.status && row.status.checkedAt > status.checkedAt) return;
    await ctx.db.patch(designSystemId, { status: cleanStatus(status) });
  },
});
