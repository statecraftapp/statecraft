// Start a command and stop everything it started.
//
// Both ways of building use this: the worker in Local mode, and the build
// runner on a team server.

import { spawn, type ChildProcess } from 'node:child_process';
import { collectDescendants, killSurvivors } from './procTree.js';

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
  const child = spawn(spec.bin, spec.args, {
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
