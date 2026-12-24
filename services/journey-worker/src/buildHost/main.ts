// Entry point for the build runner. See `runnerServer.ts`.

import { log } from '../log.js';
import { killAllCommands, startRunner } from './runnerServer.js';

const socketPath = process.env.STATECRAFT_BUILD_SOCKET;
const treesDir = process.env.STATECRAFT_BUILD_DIR;
if (!socketPath || !treesDir) {
  console.error('The build runner needs STATECRAFT_BUILD_SOCKET and STATECRAFT_BUILD_DIR.');
  process.exit(1);
}
const gid = Number(process.env.STATECRAFT_BUILD_SOCKET_GID);
await startRunner({
  socketPath,
  treesDir,
  accounts: process.env.STATECRAFT_BUILD_UIDS,
  socketGid: Number.isInteger(gid) && gid > 0 ? gid : undefined,
});
log.info('build runner: ready', { uid: process.getuid?.() });
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    killAllCommands();
    process.exit(0);
  });
}
