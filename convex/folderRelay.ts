import { v } from '../server/runtime/values';
import { internalQuery } from './_generated/server';
import { verifyFolderRow } from './lib/folderRelay';

// Called by the always-on folder-serve relay (issue #223) via
// `POST /api/folder-relay/verify` to verify one side of a rendezvous before it
// bridges the socket pair. A folder-served run is a `runs` row (journey import,
// DS import, component import, preview build, or an export that writes into the
// user's working tree; that export's grant is the only apply-mode one).
// `verifyFolderRow` refuses a row that does not read a folder.
//
// The presented credentials are the auth; see `verifyFolderRow`. Returns
// `{ ok, workspaceId? }`; the relay only pairs a serve+worker that both return
// ok for the same runId.
export const _verifyFolderRelay = internalQuery({
  args: {
    runId: v.string(),
    role: v.union(v.literal('serve'), v.literal('worker')),
    // serve side
    secret: v.optional(v.string()),
    // worker side
    serviceToken: v.optional(v.string()),
    attemptId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const rid = ctx.db.normalizeId('runs', args.runId);
    if (rid) {
      return verifyFolderRow(ctx, await ctx.db.get(rid), args);
    }
    return { ok: false as const, reason: 'bad-run-id' };
  },
});
