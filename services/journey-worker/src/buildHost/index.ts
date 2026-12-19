// Where repository code runs.
//
// On a team server it runs in the build runner, under an account for the
// workspace it belongs to. In Local mode there is one account, so the worker
// starts it directly.
//
// `openTree` gives the folder to build in. `runBuild` runs a command to the
// end. `startBuild` starts one that keeps running, such as a dev server.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { buildChildEnv } from '../childEnv.js';
import { describeError } from '../errors.js';
import { log } from '../log.js';
import { startCommand } from './process.js';
import {
  Frame,
  drained,
  readFrames,
  writeFrame,
  writeJson,
  type Reply,
  type Request,
} from './protocol.js';
import { listTree } from './treeCopy.js';

/** How long the runner may say nothing while it copies or removes files. */
const REPLY_TIMEOUT_MS = 5 * 60 * 1000;
/** How long to wait for word that a killed command has gone. */
const KILLED_TIMEOUT_MS = 15_000;
/** How long to wait for the runner, which the launcher restarts if it stops. */
const CONNECT_TIMEOUT_MS = 20_000;
/** Output kept from one command. The end is what says why it failed. */
const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
/** Time between SIGTERM and SIGKILL. */
const DEFAULT_GRACE_MS = 5_000;

function runnerSocket(): string | null {
  return process.env.STATECRAFT_BUILD_SOCKET?.trim() || null;
}

const buildOwner = new AsyncLocalStorage<string>();

/**
 * Run `work` with its builds belonging to a workspace. On a team server each
 * workspace builds under an account of its own, so a build started outside
 * this is refused.
 */
export function withBuildOwner<T>(workspaceId: string, work: () => T): T {
  return buildOwner.run(workspaceId, work);
}

function currentOwner(): string {
  const owner = buildOwner.getStore();
  if (!owner) throw new Error('This build does not say which workspace it is for.');
  return owner;
}

/** Whether builds run under separate accounts. */
export function buildsAreSeparate(): boolean {
  return runnerSocket() !== null;
}

async function connect(socketPath: string): Promise<net.Socket> {
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  for (;;) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(socketPath);
        socket.once('error', reject);
        socket.once('connect', () => {
          socket.off('error', reject);
          socket.on('error', () => undefined);
          resolve(socket);
        });
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ECONNREFUSED') || Date.now() > deadline) {
        throw new Error(`The build runner is not answering (${code ?? String(err)}).`, { cause: err });
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

function stopWhenSilent(socket: net.Socket): void {
  socket.setTimeout(REPLY_TIMEOUT_MS, () => socket.destroy(new Error('The build runner stopped answering.')));
}

function parseReply(payload: Buffer): Reply {
  const reply = JSON.parse(payload.toString()) as Reply;
  if (reply.event === 'error') throw new Error(reply.message);
  return reply;
}

// -- Source trees -------------------------------------------------------------

export interface BuildTree {
  /** The folder to build in. */
  root: string;
  /** The same file in the build's folder. */
  path(sourcePath: string): string;
  /** Replace the build folder's path with the source's in text a person reads. */
  toSourceText(text: string): string;
}

/** Trees brought up to date since the worker last made or reset them, and the workspaces they are for. */
const synced = new Map<string, Set<string>>();

function treeKey(sourceRoot: string): string {
  return createHash('sha256').update(path.resolve(sourceRoot)).digest('hex').slice(0, 32);
}

/** Put the build's copy back to the source files the next time it is opened. */
export function resetTree(sourceRoot: string): void {
  synced.delete(path.resolve(sourceRoot));
}

/**
 * Get the folder to build `sourceRoot` in, up to date with it. In Local mode
 * that is `sourceRoot` itself. Call it again after changing source files.
 *
 * The first call for a tree removes what earlier builds left in the copy.
 * `keepBuilt` leaves it, for a dev server that needs the last build's output.
 */
export async function openTree(sourceRoot: string, opts: { keepBuilt?: boolean } = {}): Promise<BuildTree> {
  const socketPath = runnerSocket();
  const resolved = path.resolve(sourceRoot);
  if (!socketPath) {
    return { root: sourceRoot, path: (p) => p, toSourceText: (text) => text };
  }
  const owner = currentOwner();
  const entries = await listTree(resolved);
  const socket = await connect(socketPath);
  stopWhenSilent(socket);
  let root: string | undefined;
  try {
    const frames = readFrames(socket);
    const reply = async (): Promise<Reply> => {
      const next = await frames.next();
      if (next.done) throw new Error('The build runner stopped while copying files.');
      return parseReply(next.value.payload);
    };
    const request: Request = {
      op: 'sync',
      owner,
      key: treeKey(resolved),
      name: path.basename(resolved),
      reset: !synced.get(resolved)?.has(owner) && !opts.keepBuilt,
      entries,
    };
    writeJson(socket, request);
    const need = await reply();
    if (need.event !== 'need') throw new Error('Unexpected reply from the build runner.');
    for (const index of need.indexes) {
      const entry = entries[index];
      if (entry?.kind !== 'file') throw new Error('The build runner asked for something that is not a file.');
      for await (const chunk of createReadStream(path.join(resolved, entry.path)) as AsyncIterable<Buffer>) {
        if (!writeFrame(socket, Frame.DATA, chunk)) await drained(socket);
      }
      writeFrame(socket, Frame.END);
    }
    const done = await reply();
    if (done.event === 'done') root = done.root;
  } finally {
    socket.destroy();
  }
  if (!root) throw new Error('Unexpected reply from the build runner.');
  synced.set(resolved, (synced.get(resolved) ?? new Set()).add(owner));
  const buildRoot = root;
  return {
    root: buildRoot,
    path(sourcePath) {
      const rel = path.relative(resolved, path.resolve(sourcePath));
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`${sourcePath} is not inside ${resolved}.`);
      }
      return path.join(buildRoot, rel);
    },
    toSourceText: (text) => text.replaceAll(buildRoot, resolved),
  };
}

/**
 * Remove the build's copy of a source tree that is being deleted. A failure is
 * logged, and the runner removes the copy later because nothing uses it.
 */
export async function removeTree(sourceRoot: string): Promise<void> {
  resetTree(sourceRoot);
  const socketPath = runnerSocket();
  if (!socketPath) return;
  try {
    const socket = await connect(socketPath);
    stopWhenSilent(socket);
    try {
      writeJson(socket, { op: 'remove', key: treeKey(sourceRoot) });
      for await (const { payload } of readFrames(socket)) parseReply(payload);
    } finally {
      socket.destroy();
    }
  } catch (err) {
    log.warn('build copy was not removed', { sourceRoot, error: describeError(err) });
  }
}

// -- Commands -----------------------------------------------------------------

export interface BuildCommand {
  bin: string;
  args: string[];
  cwd: string;
  /** Values this command needs on top of the shared ones. See `childEnv.ts`. */
  env?: Record<string, string>;
}

export interface BuildProcess {
  stdout: Readable;
  stderr: Readable;
  /** `error` when the command could not start, then `exit` and `close`. */
  events: EventEmitter;
  writeInput(text: string): void;
  endInput(): void;
  /** Signal the command and everything it started. */
  kill(signal: NodeJS.Signals): void;
  /** Stop waiting for the command. The runner kills it when it sees this. */
  abandon(): void;
}

/**
 * Start a command that keeps running. Its input stays open until `endInput`,
 * so a command that stops when its input closes also stops with the worker.
 */
export function startBuild(command: BuildCommand): BuildProcess {
  const env = buildChildEnv(command.env);
  const socketPath = runnerSocket();
  const events = new EventEmitter();
  // An `error` with no listener would end the worker.
  events.on('error', () => undefined);

  if (!socketPath) {
    const started = startCommand({ ...command, env, stdin: true });
    const { child } = started;
    child.stdin!.on('error', () => undefined);
    child.on('error', (err) => events.emit('error', err));
    child.on('exit', (code, signal) => events.emit('exit', code, signal));
    child.on('close', (code, signal) => events.emit('close', code, signal));
    return {
      stdout: child.stdout!,
      stderr: child.stderr!,
      events,
      writeInput: (text) => void child.stdin!.write(text),
      endInput: () => void child.stdin!.end(),
      kill: (signal) => started.kill(signal),
      abandon: () => started.kill('SIGKILL'),
    };
  }

  const owner = currentOwner();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const connected = connect(socketPath);
  const withSocket = (use: (socket: net.Socket) => void) => void connected.then(use, () => undefined);
  void (async () => {
    let started = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    try {
      const socket = await connected;
      writeJson(socket, {
        op: 'spawn',
        owner,
        bin: command.bin,
        args: command.args,
        cwd: command.cwd,
        env: env as Record<string, string>,
      });
      for await (const { type, payload } of readFrames(socket)) {
        if (type === Frame.STDOUT) stdout.write(payload);
        else if (type === Frame.STDERR) stderr.write(payload);
        else if (type === Frame.JSON) {
          const reply = parseReply(payload);
          if (reply.event === 'spawned') started = true;
          else if (reply.event === 'exit') exit = { code: reply.code, signal: reply.signal };
        }
      }
      if (!exit) stderr.write('\nThe build runner stopped.\n');
    } catch (err) {
      if (!started) {
        stdout.end();
        stderr.end();
        events.emit('error', err);
        return;
      }
      stderr.write(`\n${err instanceof Error ? err.message : String(err)}\n`);
    }
    const { code, signal } = exit ?? { code: null, signal: null };
    events.emit('exit', code, signal);
    let open = 2;
    for (const stream of [stdout, stderr]) {
      stream.once('end', () => {
        open -= 1;
        if (open === 0) events.emit('close', code, signal);
      });
      stream.end();
      // `end` never comes on a stream nobody reads.
      if (stream.readableFlowing === null) stream.resume();
    }
  })();
  return {
    stdout,
    stderr,
    events,
    writeInput: (text) => withSocket((socket) => writeFrame(socket, Frame.DATA, Buffer.from(text))),
    endInput: () => withSocket((socket) => writeFrame(socket, Frame.END)),
    kill: (signal) => withSocket((socket) => writeJson(socket, { kill: signal })),
    abandon: () => withSocket((socket) => void socket.destroy()),
  };
}

/** Cut only now and then, because each cut copies everything kept. */
function keepEnd(text: string): string {
  return text.length > 2 * MAX_OUTPUT_CHARS ? text.slice(-MAX_OUTPUT_CHARS) : text;
}

export type BuildResult =
  | { kind: 'ok'; exitCode: number; stdout: string; stderr: string }
  | { kind: 'timeout'; stdout: string; stderr: string }
  | { kind: 'cancelled'; stdout: string; stderr: string }
  | { kind: 'spawn_failed'; message: string };

/**
 * Run a command to the end and collect its output. On a timeout or a cancel it
 * gets SIGTERM, then SIGKILL after `graceMs`.
 */
export function runBuild(
  command: BuildCommand & {
    timeoutMs: number;
    /** Time to stop cleanly after a timeout. */
    graceMs?: number;
    signal?: AbortSignal;
    input?: string;
  },
): Promise<BuildResult> {
  const { timeoutMs, signal, input } = command;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stopped: 'timeout' | 'cancelled' | null = null;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const proc = startBuild(command);
    if (input !== undefined) proc.writeInput(input);
    proc.endInput();

    const stop = (why: 'timeout' | 'cancelled', graceMs: number) => {
      if (settled || stopped) return;
      stopped = why;
      proc.kill('SIGTERM');
      killTimer = setTimeout(() => {
        proc.kill('SIGKILL');
        // A runner that does not answer must not hold up the run.
        killTimer = setTimeout(() => {
          proc.abandon();
          settle({ kind: why, stdout, stderr });
        }, KILLED_TIMEOUT_MS);
      }, graceMs);
    };
    const timer = setTimeout(() => stop('timeout', command.graceMs ?? DEFAULT_GRACE_MS), timeoutMs);
    const onAbort = () => stop('cancelled', DEFAULT_GRACE_MS);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const settle = (result: BuildResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    proc.stdout.setEncoding('utf8').on('data', (text: string) => {
      stdout = keepEnd(stdout + text);
    });
    proc.stderr.setEncoding('utf8').on('data', (text: string) => {
      stderr = keepEnd(stderr + text);
    });
    proc.events.on('error', (err: Error) => settle({ kind: 'spawn_failed', message: err.message }));
    proc.events.on('close', (code: number | null) => {
      // A process that left the group can outlive the command.
      if (stopped) proc.kill('SIGKILL');
      settle(stopped ? { kind: stopped, stdout, stderr } : { kind: 'ok', exitCode: code ?? -1, stdout, stderr });
    });
  });
}
