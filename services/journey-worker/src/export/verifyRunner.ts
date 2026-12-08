// Verify the agent's generated code against the repo's own toolchain (issue
// #186). Runs the repo's package manager to install deps (with --ignore-scripts
// by default, since install lifecycle scripts are arbitrary code), then typecheck → lint → (opt)
// build, returning the first failure classified. `spawnAndCollect` /
// `stripAnsi` / `tailLines` are copied from dsImport/bundlerRunner.ts.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { buildChildEnv } from '../childEnv.js';
import { log } from '../log.js';

const SIGTERM_GRACE_MS = 5_000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const CMD_TIMEOUT_MS = 8 * 60 * 1000;

// `verify` executes the repo's own toolchain (lint configs, tsconfig, an
// override shell string), so its children get `buildChildEnv` (childEnv.ts),
// never the worker's own environment.
export function buildVerifyEnv(): NodeJS.ProcessEnv {
  return buildChildEnv({ CI: '1', GIT_TERMINAL_PROMPT: '0' });
}

type SpawnResult =
  | { kind: 'ok'; exitCode: number; stdout: string; stderr: string }
  | { kind: 'timeout'; stdout: string; stderr: string }
  | { kind: 'cancelled'; stdout: string; stderr: string }
  | { kind: 'spawn_failed'; message: string };

function spawnAndCollect(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const child = spawn(bin, args, {
      cwd,
      env: buildVerifyEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (typeof child.pid === 'number') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already dead */
        }
      }
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'spawn_failed', message: err.message });
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGKILL');
    }, timeoutMs);

    let onAbort: (() => void) | undefined;
    let killGraceTimer: NodeJS.Timeout | undefined;
    if (signal) {
      onAbort = () => {
        if (settled || cancelled || timedOut) return;
        cancelled = true;
        killGroup('SIGTERM');
        killGraceTimer = setTimeout(() => {
          if (!settled) killGroup('SIGKILL');
        }, SIGTERM_GRACE_MS);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (cancelled) resolve({ kind: 'cancelled', stdout, stderr });
      else if (timedOut) resolve({ kind: 'timeout', stdout, stderr });
      else resolve({ kind: 'ok', exitCode: typeof code === 'number' ? code : -1, stdout, stderr });
    });
  });
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

function tailLines(s: string, n: number): string {
  return stripAnsi(s).split(/\r?\n/).slice(-n).join('\n').trim();
}

export interface VerifyResult {
  ok: boolean;
  phase: 'install' | 'typecheck' | 'lint' | 'build' | 'command' | 'none';
  classifiedError?: string;
  hint?: string;
  stderrTail?: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

// Lockfile sniff only. Deliberately does not read package.json#packageManager:
// that field is corepack's business, and honouring it here would mean resolving
// and downloading a version, which install does anyway. So the version behind
// the returned name is chosen elsewhere (corepack's LKG, pinned in the
// Dockerfile) and is invisible from here, hence `logResolvedPackageManager`
// below.
async function detectPackageManager(repoRoot: string): Promise<'pnpm' | 'yarn' | 'npm'> {
  if (await exists(path.join(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (await exists(path.join(repoRoot, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

// Record which package-manager build is about to run, before it runs. The name
// (`pnpm`) is chosen by the lockfile; the version behind it is chosen by
// corepack, and until this existed nothing anywhere wrote it down, so when a
// bad pnpm release crashed inside its own code, the only trace of which version
// had run was a path buried in a stack frame. Best-effort: a failure to probe
// must never block the install that follows.
async function logResolvedPackageManager(pm: string, cwd: string): Promise<void> {
  try {
    const [version, which] = await Promise.all([
      spawnAndCollect(pm, ['--version'], cwd, 30_000),
      spawnAndCollect('sh', ['-c', `command -v ${pm}`], cwd, 30_000),
    ]);
    const v = version.kind === 'ok' ? version.stdout.trim().split('\n').pop() ?? '?' : '?';
    const bin = which.kind === 'ok' ? which.stdout.trim() : '?';
    // A corepack shim resolves its version from a Last Known Good file rather
    // than from the binary on disk, so the distinction changes where you look
    // when the version is wrong.
    const via = bin.includes('corepack') ? ' (corepack shim)' : '';
    log.info(`[verify] package manager: ${pm} ${v} at ${bin}${via}`);
  } catch {
    log.info(`[verify] package manager: ${pm} (version probe failed)`);
  }
}

async function readScripts(repoRoot: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    return pkg.scripts ?? {};
  } catch {
    return {};
  }
}

// Turn a discovered/override command into an argv for spawn. Override commands
// are arbitrary shell strings, so route them through `sh -c`.
function shellArgv(cmd: string): { bin: string; args: string[] } {
  return { bin: 'sh', args: ['-c', cmd] };
}

export async function runVerify(args: {
  repoRoot: string;
  overrideCommands?: string[];
  allowDependencyChanges: boolean;
  signal?: AbortSignal;
}): Promise<VerifyResult> {
  const { repoRoot, overrideCommands, signal } = args;
  const pm = await detectPackageManager(repoRoot);
  await logResolvedPackageManager(pm, repoRoot);

  // 1. Install — needed because the shallow clone has no node_modules. Skip the
  //    project's own lifecycle scripts by default (arbitrary code execution).
  const installArgs =
    pm === 'npm'
      ? ['install', '--no-audit', '--no-fund', '--ignore-scripts']
      : pm === 'pnpm'
        ? ['install', '--ignore-scripts']
        : ['install', '--ignore-scripts'];
  const install = await spawnAndCollect(pm, installArgs, repoRoot, INSTALL_TIMEOUT_MS, signal);
  if (install.kind === 'cancelled') return { ok: false, phase: 'install', classifiedError: 'cancelled' };
  if (install.kind === 'timeout') {
    return { ok: false, phase: 'install', classifiedError: 'install_timeout', hint: 'Dependency install exceeded the time budget.' };
  }
  if (install.kind === 'spawn_failed') {
    return { ok: false, phase: 'install', classifiedError: 'pm_missing', hint: `Could not run ${pm}: ${install.message}` };
  }
  if (install.exitCode !== 0) {
    return {
      ok: false,
      phase: 'install',
      classifiedError: 'install_failed',
      hint: `${pm} install exited ${install.exitCode}. The repo may pin a package manager or Node version this environment lacks.`,
      stderrTail: tailLines(install.stderr || install.stdout, 40),
    };
  }

  // 2. Build the command list.
  const commands: Array<{ phase: VerifyResult['phase']; bin: string; args: string[]; label: string }> = [];
  if (overrideCommands && overrideCommands.length > 0) {
    for (const cmd of overrideCommands) {
      const { bin, args: a } = shellArgv(cmd);
      commands.push({ phase: 'command', bin, args: a, label: cmd });
    }
  } else {
    const scripts = await readScripts(repoRoot);
    const runner = pm; // `<pm> run <script>`
    // typecheck: prefer a `typecheck` script, else tsc --noEmit if TS is present.
    if (scripts.typecheck) {
      commands.push({ phase: 'typecheck', bin: runner, args: ['run', 'typecheck'], label: `${pm} run typecheck` });
    } else if (await exists(path.join(repoRoot, 'tsconfig.json'))) {
      const { bin, args: a } = shellArgv('npx --no-install tsc --noEmit');
      commands.push({ phase: 'typecheck', bin, args: a, label: 'tsc --noEmit' });
    }
    // lint second.
    if (scripts.lint) {
      commands.push({ phase: 'lint', bin: runner, args: ['run', 'lint'], label: `${pm} run lint` });
    }
    // Full build is intentionally not run by default (slow, side-effectful);
    // it's only reached via an explicit verify-command override.
  }

  if (commands.length === 0) {
    return {
      ok: true,
      phase: 'none',
      hint: 'No typecheck/lint discovered — install succeeded but there was nothing to verify. Consider passing a verify command.',
    };
  }

  // 3. Run in order; first failure wins.
  for (const c of commands) {
    const res = await spawnAndCollect(c.bin, c.args, repoRoot, CMD_TIMEOUT_MS, signal);
    if (res.kind === 'cancelled') return { ok: false, phase: c.phase, classifiedError: 'cancelled' };
    if (res.kind === 'timeout') {
      return { ok: false, phase: c.phase, classifiedError: 'timeout', hint: `\`${c.label}\` exceeded the time budget.` };
    }
    if (res.kind === 'spawn_failed') {
      return { ok: false, phase: c.phase, classifiedError: 'spawn_failed', hint: `Could not run \`${c.label}\`: ${res.message}` };
    }
    if (res.exitCode !== 0) {
      return {
        ok: false,
        phase: c.phase,
        classifiedError: `${c.phase}_failed`,
        hint: `\`${c.label}\` exited ${res.exitCode}. Read the errors below, fix the offending files, then verify again.`,
        stderrTail: tailLines(`${res.stdout}\n${res.stderr}`, 60),
      };
    }
  }

  return { ok: true, phase: 'none' };
}
