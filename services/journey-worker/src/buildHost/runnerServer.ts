// The build runner.
//
// On a team server the launcher starts this as root. The worker connects over
// a Unix socket and asks it to copy a source tree, run a command in the copy,
// or remove the copy. Everything it starts runs as the build account of the
// workspace the request names (`accounts.ts`), never as root or the worker.
//
// Without accounts it runs everything as itself. Tests use that.

import { existsSync, promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../log.js';
import { describeError } from '../errors.js';
import { parseAccountRange, BuildAccounts, type Account } from './accounts.js';
import { startCommand, type StartedCommand } from './process.js';
import {
  Frame,
  drained,
  readFrames,
  writeFrame,
  writeJson,
  type ControlMessage,
  type Frames,
  type Request,
  type SpawnRequest,
  type SyncRequest,
} from './protocol.js';
import { copyDir, syncTree } from './treeServer.js';

const HELPER = fileURLToPath(new URL('./treeHelper.ts', import.meta.url));
const PREBUNDLED_HELPER = fileURLToPath(new URL('../../dist/treeHelper.mjs', import.meta.url));
const TSX = import.meta.resolve('tsx');

function helperArgs(trees: string): { args: string[]; cwd: string } {
  if (
    existsSync(PREBUNDLED_HELPER) &&
    (!existsSync(HELPER) ||
      process.env.STATECRAFT_PREBUNDLED_TASKS === '1' ||
      process.env.NODE_ENV === 'production')
  ) {
    return { args: [PREBUNDLED_HELPER, trees], cwd: path.dirname(PREBUNDLED_HELPER) };
  }
  return { args: ['--import', TSX, HELPER, trees], cwd: path.dirname(HELPER) };
}

/** A copy unused for this long is removed. */
const COPY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const CLEAN_UP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** How many commands are running in each folder. */
const running = new Map<string, number>();
const commands = new Set<StartedCommand>();

/** Kill every running command. Called when the runner stops. */
export function killAllCommands(): void {
  for (const command of commands) command.sweep();
}

interface Runner {
  treesDir: string;
  accounts: BuildAccounts | null;
}

/**
 * The environment for a build. The worker's `HOME` and temp folder are its
 * own, and a build cannot use them.
 */
export function runnerEnv(requested: Record<string, string>, own: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...requested };
  for (const k of ['HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL']) {
    if (own[k] === undefined) delete env[k];
    else env[k] = own[k];
  }
  return env;
}

async function handleSpawn(socket: net.Socket, frames: Frames, runner: Runner, req: SpawnRequest): Promise<void> {
  const { accounts } = runner;
  const command = accounts
    ? accounts.start(await accounts.forOwner(req.owner), req)
    : startCommand({ bin: req.bin, args: req.args, cwd: req.cwd, env: runnerEnv(req.env), stdin: true });
  const { child } = command;
  let exited = false;
  commands.add(command);
  running.set(req.cwd, (running.get(req.cwd) ?? 0) + 1);
  const finished = () => {
    if (!commands.delete(command)) return;
    const left = (running.get(req.cwd) ?? 1) - 1;
    if (left > 0) running.set(req.cwd, left);
    else running.delete(req.cwd);
  };

  child.on('spawn', () => writeJson(socket, { event: 'spawned', pid: child.pid! }));
  child.on('error', (err) => {
    finished();
    writeJson(socket, { event: 'error', message: err.message });
    socket.end();
  });
  // A command that closes its input early is not an error.
  child.stdin!.on('error', () => undefined);
  for (const [stream, type] of [
    [child.stdout!, Frame.STDOUT],
    [child.stderr!, Frame.STDERR],
  ] as const) {
    stream.on('data', (chunk: Buffer) => {
      if (writeFrame(socket, type, chunk)) return;
      stream.pause();
      void drained(socket).then(() => stream.resume());
    });
  }
  child.on('exit', () => {
    exited = true;
    finished();
    command.sweep();
  });
  child.on('close', (code, signal) => {
    writeJson(socket, { event: 'exit', code, signal });
    socket.end();
  });
  // The worker has gone, or no longer wants the command.
  socket.on('close', () => {
    if (!exited) command.kill('SIGKILL');
  });

  for await (const { type, payload } of frames) {
    if (type === Frame.DATA) child.stdin!.write(payload);
    else if (type === Frame.END) child.stdin!.end();
    else if (type === Frame.JSON) command.kill((JSON.parse(payload.toString()) as ControlMessage).kill);
  }
}

/** Bring a copy up to date in a process of the account that builds in it. */
async function syncAs(
  accounts: BuildAccounts,
  account: Account,
  socket: net.Socket,
  frames: Frames,
  req: SyncRequest,
): Promise<void> {
  const { args, cwd } = helperArgs(account.trees);
  const command = accounts.start(account, {
    bin: process.execPath,
    args,
    cwd,
    env: { PATH: process.env.PATH },
  });
  const { child } = command;
  let stderr = '';
  child.stderr!.on('data', (c: Buffer) => (stderr = (stderr + c.toString()).slice(-800)));
  child.stdin!.on('error', () => undefined);
  child.stdout!.pipe(socket, { end: false });
  child.on('error', (err) => {
    writeJson(socket, { event: 'error', message: err.message });
    socket.end();
  });
  child.on('close', (code) => {
    if (code !== 0) writeJson(socket, { event: 'error', message: `Copying files failed. ${stderr.trim()}` });
    socket.end();
  });
  socket.on('close', () => command.kill('SIGKILL'));
  writeJson(child.stdin!, req);
  for await (const { type, payload } of frames) {
    if (!writeFrame(child.stdin!, type, payload)) await drained(child.stdin!);
  }
  child.stdin!.end();
}

async function removeCopy(runner: Runner, key: string): Promise<void> {
  const { accounts, treesDir } = runner;
  if (!accounts) {
    await fs.rm(copyDir(treesDir, key), { recursive: true, force: true });
    return;
  }
  for (const account of accounts.all()) {
    const dir = copyDir(account.trees, key);
    if (await fs.lstat(dir).catch(() => null)) await accounts.remove(account, dir);
  }
}

async function handle(socket: net.Socket, runner: Runner): Promise<void> {
  const frames = readFrames(socket);
  const first = await frames.next();
  if (first.done) return;
  const req = JSON.parse(first.value.payload.toString()) as Request;
  const { accounts, treesDir } = runner;
  switch (req.op) {
    case 'spawn':
      return handleSpawn(socket, frames, runner, req);
    case 'sync':
      if (accounts) return syncAs(accounts, await accounts.forOwner(req.owner), socket, frames, req);
      return syncTree(socket, frames, treesDir, req);
    case 'remove':
      await removeCopy(runner, req.key);
      writeJson(socket, { event: 'done' });
      socket.end();
      return;
    case 'ping':
      writeJson(socket, { event: 'done' });
      socket.end();
      return;
  }
}

async function removeOldCopies(treesDir: string, remove: (dir: string) => Promise<void>): Promise<void> {
  for (const name of await fs.readdir(treesDir)) {
    const dir = path.join(treesDir, name);
    if ([...running.keys()].some((cwd) => cwd.startsWith(dir + path.sep))) continue;
    // `entries.json` is written each time the copy is brought up to date.
    const stat = await fs.stat(path.join(dir, 'entries.json')).catch(() => fs.stat(dir).catch(() => null));
    if (stat && Date.now() - stat.mtimeMs > COPY_MAX_AGE_MS) await remove(dir);
  }
}

async function cleanUpCopies({ treesDir, accounts }: Runner): Promise<void> {
  if (!accounts) {
    await removeOldCopies(treesDir, (dir) => fs.rm(dir, { recursive: true, force: true }));
    return;
  }
  for (const account of accounts.all()) {
    await removeOldCopies(account.trees, (dir) => accounts.remove(account, dir));
  }
  await accounts.retire(COPY_MAX_AGE_MS);
}

/**
 * Listen on `socketPath` and keep copies in `treesDir`. `accounts` is the
 * range of accounts to build as, and `socketGid` the group that may connect.
 */
export async function startRunner(opts: {
  socketPath: string;
  treesDir: string;
  accounts?: string;
  socketGid?: number;
}): Promise<net.Server> {
  await fs.mkdir(opts.treesDir, { recursive: true });
  let accounts: BuildAccounts | null = null;
  if (opts.accounts !== undefined) {
    const range = parseAccountRange(opts.accounts);
    if (!range) throw new Error(`Not a range of accounts: ${opts.accounts}`);
    accounts = await BuildAccounts.open(opts.treesDir, range);
  }
  const runner: Runner = { treesDir: opts.treesDir, accounts };
  const cleanUp = () =>
    cleanUpCopies(runner).catch((err) =>
      log.warn('build runner: could not remove old copies', { error: describeError(err) }),
    );
  await cleanUp();
  setInterval(() => void cleanUp(), CLEAN_UP_INTERVAL_MS).unref();
  await fs.rm(opts.socketPath, { force: true });
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    handle(socket, runner).catch((err: unknown) => {
      writeJson(socket, { event: 'error', message: describeError(err) });
      socket.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.socketPath, resolve);
  });
  // The launcher also keeps everyone but the worker out of the folder.
  if (opts.socketGid !== undefined) await fs.chown(opts.socketPath, 0, opts.socketGid);
  await fs.chmod(opts.socketPath, 0o660);
  return server;
}
