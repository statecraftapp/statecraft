// Start a command and stop everything it started.
//
// Both ways of building use this: the worker in Local mode, and the build
// runner on a team server.

import { spawn, type ChildProcess } from 'node:child_process';
import { collectDescendants, killSurvivors } from './procTree.js';

export interface BuildResourceLimits {
  /** Virtual memory ceiling in MiB (`prlimit --as`, Linux only). */
  maxMemoryMb?: number;
  /** CPU time ceiling in seconds (`prlimit --cpu`, Linux only). */
  maxCpuSeconds?: number;
  /** Single-file write ceiling in MiB (`prlimit --fsize`, Linux only). */
  maxFileSizeMb?: number;
  /** Per-UID process/thread ceiling (`prlimit --nproc`, Linux only). */
  maxProcesses?: number;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function parseBuildResourceLimits(
  env: NodeJS.ProcessEnv = process.env,
): BuildResourceLimits {
  return {
    maxMemoryMb: parseOptionalPositiveInt(env.STATECRAFT_BUILD_MAX_MEMORY_MB),
    maxCpuSeconds: parseOptionalPositiveInt(env.STATECRAFT_BUILD_MAX_CPU_SECONDS),
    maxFileSizeMb: parseOptionalPositiveInt(env.STATECRAFT_BUILD_MAX_FILE_MB),
    maxProcesses: parseOptionalPositiveInt(env.STATECRAFT_BUILD_MAX_PROCS),
  };
}

export function wrapWithPrlimit(
  bin: string,
  args: string[],
  limits: BuildResourceLimits,
  platform: NodeJS.Platform = process.platform,
): { bin: string; args: string[] } {
  if (platform !== 'linux') {
    return { bin, args };
  }
  const flags: string[] = [];
  if (limits.maxMemoryMb) {
    flags.push(`--as=${limits.maxMemoryMb * 1024 * 1024}`);
  }
  if (limits.maxCpuSeconds) {
    flags.push(`--cpu=${limits.maxCpuSeconds}`);
  }
  if (limits.maxFileSizeMb) {
    flags.push(`--fsize=${limits.maxFileSizeMb * 1024 * 1024}`);
  }
  if (limits.maxProcesses) {
    flags.push(`--nproc=${limits.maxProcesses}`);
  }
  if (flags.length === 0) {
    return { bin, args };
  }
  return {
    bin: 'prlimit',
    args: [...flags, '--', bin, ...args],
  };
}

export interface CommandSpec {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Give the process an input to read. Without this it reads nothing. */
  stdin: boolean;
  /** The account to run as, when it is not this process's own. Needs root. */
  uid?: number;
  gid?: number;
  /** Optional resource limits applied via `prlimit` on Linux. */
  limits?: BuildResourceLimits;
}

export interface StartedCommand {
  child: ChildProcess;
  /**
   * Signal the command's process group, and end on SIGKILL by killing any
   * process that left the group. The CLI's installs run in their own session,
   * so the group signal does not reach them.
   */
  kill(signal: NodeJS.Signals): void;
  /** Kill what the command left running after it exited. */
  sweep(): void;
}

export function startCommand(spec: CommandSpec): StartedCommand {
  const limits = spec.limits ?? parseBuildResourceLimits(process.env);
  const wrapped = wrapWithPrlimit(spec.bin, spec.args, limits);
  const child = spawn(wrapped.bin, wrapped.args, {
    cwd: spec.cwd,
    env: spec.env,
    ...(spec.uid !== undefined ? { uid: spec.uid, gid: spec.gid } : {}),
    stdio: [spec.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    // Its own process group, so `process.kill(-pid)` reaches the group.
    detached: true,
  });
  // Found before the first signal: once the command dies, its children move
  // to process 1 and cannot be found again.
  const descendants = new Set<number>();
  let signalling: Promise<void> = Promise.resolve();

  const signalGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group has gone.
    }
  };

  return {
    child,
    kill(signal) {
      signalling = signalling.then(async () => {
        if (child.pid === undefined) return;
        for (const pid of await collectDescendants(child.pid)) descendants.add(pid);
        signalGroup(signal);
        if (signal === 'SIGKILL') killSurvivors([...descendants]);
      });
    },
    sweep() {
      signalGroup('SIGKILL');
      if (descendants.size > 0) killSurvivors([...descendants]);
    },
  };
}
