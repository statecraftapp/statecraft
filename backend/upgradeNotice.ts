// Tells the person who runs this copy of Statecraft that their version 1
// projects are not in it, and how to import them from the files in the sync
// folder.
//
// The launcher sets STATECRAFT_HAS_V1_DATA when it finds a version 1 database
// beside the current one. On a team server only the server owner is told. In
// Local mode that is the one user.
import { internalMutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import { serverOwnerId } from './lib/serverAdmin';
import { localSingleUserEnabled } from './localUser';

const STEPS = 'https://github.com/statecraftapp/statecraft#moving-from-version-1';

/** Send the notice, unless it is not needed or the owner already has it. */
export async function sendUpgradeNotice(ctx: MutationCtx): Promise<void> {
  if (process.env.STATECRAFT_HAS_V1_DATA !== '1') return;
  const userId = await serverOwnerId(ctx);
  if (!userId) return;
  const sent = await ctx.db
    .query('notifications')
    .withIndex('by_user_created', (q) => q.eq('userId', userId))
    .filter((q) => q.eq(q.field('kind'), 'upgrade'))
    .first();
  if (sent) return;
  await ctx.db.insert('notifications', {
    userId,
    kind: 'upgrade',
    title: 'Bring your version 1 projects across',
    body: localSingleUserEnabled()
      ? 'Your version 1 projects are not in this version. They are still saved as files in your sync folder. Import your design systems, then import each project folder.'
      : 'Your version 1 projects are not in this version. The version 1 data is still on this server. Anyone who synced projects to their computer can import the folders.',
    href: STEPS,
    read: false,
  });
}

/** Run by the launcher on start, for accounts made before the notice existed. */
export const send = internalMutation({
  args: {},
  handler: async (ctx) => sendUpgradeNotice(ctx),
});
