// Best-effort process-tree sweep for the DS-import build.
//
// Killing the process group is not enough on its own.
//
// `bundlerRunner` spawns the `statecraft` binary, and the Rust daemon in turn
// spawns the repo install (`yarn`/`pnpm`/`npm`) through `output_grouped`, which
// uses `command_group::group_spawn()`, i.e. `setsid`. That puts the install in
// a new session and a new process group, so even a correct
// `process.kill(-statecraftPid, SIGKILL)` reaches only the binary itself. The
// install is in a different group, and the moment its parent dies it reparents
// to PID 1 and keeps running.
//
// On 2026-08-07 a DS import of a 28-workspace Yarn monorepo hit the 20-minute
// cap; the worker killed `statecraft`, the orphaned `yarn install` ran for
// another 2.5 hours, and the kernel OOM-killed the shared Fly machine out from
// under two other runs (`Out of memory: Killed process 773 (MainThread)
// total-vm:19563552kB`).
//
// The durable fix is on the daemon side: a SIGTERM handler that calls
// `BuildProcessRegistry::shutdown_all`. This module is the belt to that pair of
// braces. It snapshots the descendants before signalling, then kills anything
// that outlived the group signal.
//
// The ordering matters. Snapshot first: once `statecraft` exits, the orphan's
// ppid becomes 1 and the parent chain no longer identifies it.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Every transitive descendant of `rootPid`, deepest-last. Never throws. A
 * failure here degrades to "we only killed the process group", which is what
 * the code did before this module existed.
 */
export async function collectDescendants(rootPid: number): Promise<number[]> {
  try {
    const pairs =
      process.platform === 'linux' ? await readProcPairs() : await readPsPairs();
    const childrenOf = new Map<number, number[]>();
    for (const [pid, ppid] of pairs) {
      const siblings = childrenOf.get(ppid);
      if (siblings) siblings.push(pid);
      else childrenOf.set(ppid, [pid]);
    }
    const out: number[] = [];
    const queue = [rootPid];
    const seen = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const pid = queue.shift() as number;
      for (const child of childrenOf.get(pid) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        out.push(child);
        queue.push(child);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * SIGKILL each pid that is still alive. Used after the process-group signal has
 * had its chance, to catch the setsid'd grandchildren the group signal misses.
 * Returns the pids that were actually signalled, for logging.
 */
export function killSurvivors(pids: readonly number[]): number[] {
  const killed: number[] = [];
  for (const pid of pids) {
    // Guard against the pid having been recycled onto something else. We
    // accept this narrow race: the window is the few seconds between snapshot
    // and sweep, inside a container we own.
    try {
      process.kill(pid, 0);
    } catch {
      continue; // already gone
    }
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // exited between the liveness probe and the kill, which is fine
    }
  }
  return killed;
}

// Linux: parse /proc/<pid>/stat. Field 4 is ppid, but field 2 (`comm`) is
// wrapped in parens and may itself contain spaces and parens, so split from the
// last ')' rather than tokenising the whole line.
async function readProcPairs(): Promise<Array<[number, number]>> {
  const entries = await fs.readdir('/proc');
  const pairs: Array<[number, number]> = [];
  await Promise.all(
    entries.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return;
      try {
        const stat = await fs.readFile(path.join('/proc', entry, 'stat'), 'utf8');
        const close = stat.lastIndexOf(')');
        if (close < 0) return;
        // After "<pid> (comm)" comes " <state> <ppid> ..."
        const rest = stat.slice(close + 1).trim().split(/\s+/);
        const ppid = Number(rest[1]);
        const pid = Number(entry);
        if (Number.isFinite(pid) && Number.isFinite(ppid)) pairs.push([pid, ppid]);
      } catch {
        // process exited mid-walk, so skip it
      }
    }),
  );
  return pairs;
}

// macOS (local dev): no /proc, so shell out.
function readPsPairs(): Promise<Array<[number, number]>> {
  return new Promise((resolve) => {
    execFile('ps', ['-eo', 'pid=,ppid='], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve([]);
        return;
      }
      const pairs: Array<[number, number]> = [];
      for (const line of stdout.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)$/);
        if (!m) continue;
        pairs.push([Number(m[1]), Number(m[2])]);
      }
      resolve(pairs);
    });
  });
}

interface ProcInfo {
  ppid: number;
  uid: number;
}

/** Every process with its parent and account. Empty where there is no /proc. */
async function readProcInfo(): Promise<Map<number, ProcInfo>> {
  const out = new Map<number, ProcInfo>();
  const names = await fs.readdir('/proc').catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      if (!/^\d+$/.test(name)) return;
      const text = await fs.readFile(`/proc/${name}/status`, 'utf8').catch(() => '');
      const ppid = /^PPid:\s+(\d+)/m.exec(text);
      const uid = /^Uid:\s+(\d+)/m.exec(text);
      const ended = /^State:\s+[ZX]/m.test(text);
      if (ppid && uid && !ended) out.set(Number(name), { ppid: Number(ppid[1]), uid: Number(uid[1]) });
    }),
  );
  return out;
}

/** A process that keeps starting copies of itself is killed a generation at a time. */
const MAX_PASSES = 50;

/**
 * Kill every process of the accounts `owned` matches, except those `isLive`
 * names and what they started. A process that left its group and lost its
 * parent is found this way, because its account does not change.
 */
export async function killStrayProcesses(
  owned: (uid: number) => boolean,
  isLive: (pid: number) => boolean,
): Promise<void> {
  if (process.platform !== 'linux') return;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const all = await readProcInfo();
    const stray = (start: number): boolean => {
      for (let pid = start, steps = 0; steps < 1000; steps++) {
        if (isLive(pid)) return false;
        const info = all.get(pid);
        if (!info || info.ppid <= 1) return true;
        // The runner and the launcher are in no build account.
        if (pid !== start && !owned(info.uid)) return true;
        pid = info.ppid;
      }
      return true;
    };
    const strays = [...all].filter(([pid, info]) => owned(info.uid) && stray(pid)).map(([pid]) => pid);
    if (strays.length === 0) return;
    killSurvivors(strays);
  }
}
