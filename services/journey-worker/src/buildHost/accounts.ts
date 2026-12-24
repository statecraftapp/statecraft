// The accounts repository code runs as on a team server, one per workspace.
//
// Two builds under one account can read each other's files, environment and
// memory, whatever else keeps them apart. So each workspace gets an account of
// its own from the range the launcher is given, with its own home and temp
// folders, package caches and source copies:
//
//   <dir>/accounts.json   which workspace has which account. Root only.
//   <dir>/<uid>/          owned by root, so a build cannot swap what is in it
//     home/ tmp/ trees/   owned by the account
//
// The runner is root, because only root can start a process as another
// account. It never changes files under an account's folders itself: a build
// could put a link there and have root follow it. A process running as the
// account does that work.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { startCommand, type StartedCommand } from './process.js';
import { killStrayProcesses } from './procTree.js';

export interface Account {
  uid: number;
  home: string;
  tmp: string;
  trees: string;
}

export interface AccountRange {
  first: number;
  last: number;
}

interface Saved {
  uid: number;
  lastUsedAt: number;
}

const OWNER = /^[A-Za-z0-9_-]{1,128}$/;
const SAVE_USE_EVERY_MS = 60 * 60 * 1000;

/** Read `20000-21999`. Null when it is not a range of ordinary accounts. */
export function parseAccountRange(text: string | undefined): AccountRange | null {
  const m = /^(\d+)-(\d+)$/.exec(text?.trim() ?? '');
  if (!m) return null;
  const [first, last] = [Number(m[1]), Number(m[2])];
  return first >= 1000 && last >= first ? { first, last } : null;
}

export class BuildAccounts {
  private saved = new Map<string, Saved>();
  /** Processes the runner started, by account. Others in the account are strays. */
  private live = new Map<number, Set<number>>();
  /** One change to the accounts at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly dir: string,
    private readonly range: AccountRange,
    private readonly env: NodeJS.ProcessEnv,
    private readonly sharedDirs = ['/tmp', '/var/tmp', '/dev/shm', '/dev/mqueue'],
  ) {}

  /** Open the accounts in `dir`, and stop anything an earlier runner left running. */
  static async open(dir: string, range: AccountRange, env: NodeJS.ProcessEnv = process.env): Promise<BuildAccounts> {
    const accounts = new BuildAccounts(dir, range, env);
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o711);
    const text = await fs.readFile(accounts.file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '{}';
      throw err;
    });
    accounts.saved = new Map(Object.entries(JSON.parse(text) as Record<string, Saved>));
    await killStrayProcesses((uid) => uid >= range.first && uid <= range.last, () => false);
    for (const { uid } of accounts.saved.values()) {
      await accounts.empty(accounts.at(uid), accounts.at(uid).tmp);
      await accounts.emptyShared(accounts.at(uid));
    }
    return accounts;
  }

  private get file(): string {
    return path.join(this.dir, 'accounts.json');
  }

  private at(uid: number): Account {
    const base = path.join(this.dir, String(uid));
    return { uid, home: path.join(base, 'home'), tmp: path.join(base, 'tmp'), trees: path.join(base, 'trees') };
  }

  private change<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async save(): Promise<void> {
    const tmp = `${this.file}.new`;
    await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(this.saved)), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  /** Every account in use. */
  all(): Account[] {
    return [...this.saved.values()].map(({ uid }) => this.at(uid));
  }

  /** The account for a workspace, made on first use. */
  forOwner(owner: string): Promise<Account> {
    if (typeof owner !== 'string' || !OWNER.test(owner)) {
      return Promise.reject(new Error('A build must name its workspace.'));
    }
    return this.change(async () => {
      const now = Date.now();
      const known = this.saved.get(owner);
      if (known) {
        if (now - known.lastUsedAt > SAVE_USE_EVERY_MS) {
          known.lastUsedAt = now;
          await this.save();
        }
        return this.at(known.uid);
      }
      const used = new Set([...this.saved.values()].map((s) => s.uid));
      let uid = this.range.first;
      while (used.has(uid)) uid += 1;
      if (uid > this.range.last) {
        throw new Error('Every build account is in use. Give STATECRAFT_BUILD_UIDS a larger range.');
      }
      const account = this.at(uid);
      await this.makeFolders(account);
      this.saved.set(owner, { uid, lastUsedAt: now });
      await this.save();
      return account;
    });
  }

  private async makeFolders(account: Account): Promise<void> {
    const base = path.dirname(account.home);
    // Left by an account whose record was lost. Nothing is running in it.
    await fs.rm(base, { recursive: true, force: true });
    await fs.mkdir(base);
    for (const dir of [account.home, account.tmp, account.trees]) {
      await fs.mkdir(dir);
      await fs.chmod(dir, 0o700);
      await fs.chown(dir, account.uid, account.uid);
    }
    await fs.chown(base, 0, account.uid);
    await fs.chmod(base, 0o750);
    // The package managers that come with the server, so a build does not
    // download them. A copy, because corepack writes to its folder.
    const corepack = this.env.COREPACK_HOME;
    if (corepack) await this.run(account, 'cp', ['-R', corepack, path.join(account.home, '.corepack')]);
  }

  /** The environment for a process of `account`. */
  envFor(account: Account, requested: Record<string, string | undefined>): NodeJS.ProcessEnv {
    const { SHELL: _shell, ...rest } = requested;
    return {
      ...rest,
      HOME: account.home,
      TMPDIR: account.tmp,
      USER: `build-${account.uid}`,
      LOGNAME: `build-${account.uid}`,
      COREPACK_HOME: path.join(account.home, '.corepack'),
      VOLTA_HOME: path.join(account.home, '.volta'),
    };
  }

  /** Start a command as `account`. What it leaves running ends with the account's last command. */
  start(
    account: Account,
    spec: { bin: string; args: string[]; cwd: string; env: Record<string, string | undefined> },
  ): StartedCommand {
    const command = startCommand({
      ...spec,
      env: this.envFor(account, spec.env),
      stdin: true,
      uid: account.uid,
      gid: account.uid,
    });
    const { pid } = command.child;
    if (pid !== undefined) {
      const live = this.live.get(account.uid) ?? new Set<number>();
      this.live.set(account.uid, live);
      live.add(pid);
      command.child.once('exit', () => {
        live.delete(pid);
        void this.sweep(account);
      });
    }
    return command;
  }

  /**
   * Stop what the account's commands left running. A helper that lost its parent
   * does not say which command started it, so wait until no command is left.
   */
  private async sweep(account: Account): Promise<void> {
    if ((this.live.get(account.uid)?.size ?? 0) > 0) return;
    return killStrayProcesses(
      (uid) => uid === account.uid,
      (pid) => this.live.get(account.uid)?.has(pid) ?? false,
    );
  }

  /** Run a short command as `account`. A failure is logged. */
  private async run(account: Account, bin: string, args: string[], quiet = false): Promise<void> {
    const { child } = this.start(account, { bin, args, cwd: '/', env: { PATH: this.env.PATH } });
    let stderr = '';
    child.stdout!.resume();
    child.stderr!.on('data', (c: Buffer) => (stderr = (stderr + c.toString()).slice(-400)));
    child.stdin!.on('error', () => undefined);
    child.stdin!.end();
    const code = await new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    if (code !== 0 && !quiet) log.warn('build runner: command failed', { bin, uid: account.uid, code, stderr });
  }

  /** Remove a folder of the account, as the account. */
  remove(account: Account, target: string): Promise<void> {
    return this.run(account, 'rm', ['-rf', '--', target]);
  }

  private empty(account: Account, dir: string): Promise<void> {
    return this.run(account, 'find', [dir, '-mindepth', '1', '-delete']);
  }

  /**
   * Remove the account's files from the folders that every account can write to.
   * A build can ignore TMPDIR, and the next workspace to get the account could
   * read what it left there.
   */
  private async emptyShared(account: Account): Promise<void> {
    for (const dir of this.sharedDirs) {
      if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) continue;
      await this.run(account, 'find', [dir, '-xdev', '-mindepth', '1', '-user', String(account.uid), '-delete'], true);
    }
  }

  /** Give back the accounts of workspaces that have not built anything for `maxAgeMs`. */
  async retire(maxAgeMs: number): Promise<void> {
    await this.change(async () => {
      for (const [owner, { uid, lastUsedAt }] of this.saved) {
        if (Date.now() - lastUsedAt < maxAgeMs || (this.live.get(uid)?.size ?? 0) > 0) continue;
        const account = this.at(uid);
        for (const dir of [account.home, account.tmp, account.trees]) await this.empty(account, dir);
        await this.sweep(account);
        await this.emptyShared(account);
        // Only empty folders are left, and nothing runs as the account.
        await fs.rm(path.dirname(account.home), { recursive: true, force: true });
        this.saved.delete(owner);
        await this.save();
      }
    });
  }
}
