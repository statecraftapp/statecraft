// The runner's work on source copies: bring one up to date.
//
// On a team server this runs in a process of the workspace's build account
// (`treeHelper.ts`), because it changes files in folders a build controls.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { Frame, writeJson, type Frames, type SyncRequest } from './protocol.js';
import { planCopy } from './treeCopy.js';

const KEY = /^[a-z0-9][a-z0-9-]{0,120}$/;

export function copyDir(treesDir: string, key: string): string {
  if (!KEY.test(key)) throw new Error('Invalid copy name.');
  return path.join(treesDir, key);
}

export async function syncTree(stream: Duplex, frames: Frames, treesDir: string, req: SyncRequest): Promise<void> {
  const dir = copyDir(treesDir, req.key);
  if (req.name !== path.basename(req.name) || req.name === '' || req.name === '..' || req.name === '.') {
    throw new Error('Invalid copy name.');
  }
  await fs.mkdir(dir, { recursive: true });
  const plan = await planCopy(dir, req.name, req.entries, req.reset);
  writeJson(stream, { event: 'need', indexes: plan.need });
  for (const index of plan.need) {
    await plan.write(
      index,
      (async function* () {
        for (;;) {
          const next = await frames.next();
          if (next.done) throw new Error('The worker disconnected while sending files.');
          if (next.value.type === Frame.END) return;
          yield next.value.payload;
        }
      })(),
    );
  }
  await plan.finish();
  writeJson(stream, { event: 'done', root: plan.root });
  stream.end();
}
