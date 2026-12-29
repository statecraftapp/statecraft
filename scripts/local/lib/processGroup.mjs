// Stop a process started with `detached: true`, and everything it started.
//
// A detached child leads a new process group, and its children join that
// group unless they make their own. Signalling the negative PID reaches every
// process in the group. Windows has no process groups, so there only the
// child itself is stopped.

import { execFileSync } from 'node:child_process';

const POLL_MS = 100;

/** Whether any process in the group led by `pid` is still running. */
export function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    // EPERM means a process exists that this user cannot signal.
    return err?.code === 'EPERM';
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already gone.
  }
}

async function waitUntil(test, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return true;
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Send SIGTERM to the child's process group, wait up to `graceMs` for the
 * group to exit, then send SIGKILL to what is left. Resolves once the child
 * and its group have gone, or after `graceMs` plus 5 seconds if a process
 * ignores even SIGKILL.
 */
export async function stopProcessGroup(child, { graceMs = 5000 } = {}) {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      if (!exited(child)) child.kill('SIGKILL');
    }
    await waitUntil(() => exited(child), Math.min(graceMs, 5000));
    return;
  }
  signalGroup(pid, 'SIGTERM');
  const gone = () => exited(child) && !groupAlive(pid);
  if (!(await waitUntil(gone, graceMs))) {
    signalGroup(pid, 'SIGKILL');
    await waitUntil(gone, 5000);
  }
}
