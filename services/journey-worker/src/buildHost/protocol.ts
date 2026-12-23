// The messages between the worker and the build runner.
//
// One connection does one job. Each message is a type byte, a 4-byte length
// and the payload. `JSON` messages carry requests and replies. The others
// carry raw bytes: a process's input and output, or a file's contents.

import type { Duplex, Writable } from 'node:stream';

export const Frame = {
  JSON: 0,
  /** Input for the process, or bytes of the file being sent. */
  DATA: 1,
  /** End of the process's input, or of one file. */
  END: 2,
  STDOUT: 3,
  STDERR: 4,
} as const;
export type FrameType = (typeof Frame)[keyof typeof Frame];

const HEADER_BYTES = 5;
/** Larger than the file list of any repository worth building. */
const MAX_FRAME_BYTES = 256 * 1024 * 1024;

/** The workspace a build is for. It decides which account the build runs as. */
interface Owned {
  owner: string;
}

export interface SpawnRequest extends Owned {
  op: 'spawn';
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** One file, folder or link in a source tree. `path` uses `/`. */
export interface TreeEntry {
  path: string;
  kind: 'file' | 'dir' | 'link';
  size: number;
  /** Modification time in nanoseconds, as a string so JSON keeps it exact. */
  mtimeNs: string;
  executable: boolean;
  target?: string;
}

export interface SyncRequest extends Owned {
  op: 'sync';
  key: string;
  /** The last part of the copy's path. */
  name: string;
  /** Put the copy back to exactly the source files, keeping installed packages. */
  reset: boolean;
  entries: TreeEntry[];
}

export interface RemoveRequest {
  op: 'remove';
  key: string;
}

/** Answered with `done`. The launcher's health check sends it. */
export interface PingRequest {
  op: 'ping';
}

export type Request = SpawnRequest | SyncRequest | RemoveRequest | PingRequest;

export type Frames = AsyncGenerator<{ type: FrameType; payload: Buffer }>;

export type ControlMessage = { kill: NodeJS.Signals };

export type Reply =
  | { event: 'spawned'; pid: number }
  | { event: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  | { event: 'need'; indexes: number[] }
  | { event: 'done'; root?: string }
  | { event: 'error'; message: string };

/** Write one message. Returns false when the socket is full, as `write` does. */
export function writeFrame(socket: Writable, type: FrameType, payload: Buffer = Buffer.alloc(0)): boolean {
  if (socket.destroyed || socket.writableEnded) return true;
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(payload.length, 1);
  const ok = socket.write(header);
  return payload.length > 0 ? socket.write(payload) : ok;
}

export function writeJson(socket: Writable, message: Request | ControlMessage | Reply): boolean {
  return writeFrame(socket, Frame.JSON, Buffer.from(JSON.stringify(message)));
}

/** Resolves when the socket can take more, or has closed. */
export function drained(socket: Writable): Promise<void> {
  if (socket.destroyed || !socket.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      socket.off('drain', done);
      socket.off('close', done);
      resolve();
    };
    socket.on('drain', done);
    socket.on('close', done);
  });
}

/** Read messages one at a time, so a slow reader slows the sender down. */
export async function* readFrames(socket: Duplex): Frames {
  let parts: Buffer[] = [];
  let have = 0;
  let need = HEADER_BYTES;
  let type: FrameType | null = null;
  for await (const chunk of socket as AsyncIterable<Buffer>) {
    parts.push(chunk);
    have += chunk.length;
    while (have >= need) {
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
      const piece = all.subarray(0, need);
      const rest = all.subarray(need);
      parts = rest.length > 0 ? [rest] : [];
      have = rest.length;
      if (type === null) {
        type = piece.readUInt8(0) as FrameType;
        need = piece.readUInt32BE(1);
        if (need > MAX_FRAME_BYTES) throw new Error(`Build runner message of ${need} bytes is too large.`);
        if (need > 0) continue;
        yield { type, payload: Buffer.alloc(0) };
      } else {
        yield { type, payload: piece };
      }
      type = null;
      need = HEADER_BYTES;
    }
  }
}
