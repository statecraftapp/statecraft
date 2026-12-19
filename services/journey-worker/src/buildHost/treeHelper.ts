// Brings one source copy up to date, as the account that builds in it. The
// build runner starts this and passes the worker's messages through.

import { Duplex } from 'node:stream';
import { describeError } from '../errors.js';
import { readFrames, writeJson, type SyncRequest } from './protocol.js';
import { syncTree } from './treeServer.js';

const stream = Duplex.from({ readable: process.stdin, writable: process.stdout });
try {
  const frames = readFrames(stream);
  const first = await frames.next();
  if (!first.done) await syncTree(stream, frames, process.argv[2], JSON.parse(first.value.payload.toString()) as SyncRequest);
} catch (err) {
  writeJson(stream, { event: 'error', message: describeError(err) });
  stream.end();
}
