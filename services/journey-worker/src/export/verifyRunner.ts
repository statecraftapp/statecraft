// Verify the agent's generated code against the repo's own toolchain (issue
// #186). Runs the package manager the repo declares to install deps, without
// lifecycle scripts by default since they are arbitrary code, then the verify
// commands the repo or the handoff declares, returning the first failure
// classified. With no declared command it skips, and installs nothing. It runs
// only in a temporary clone or copy, never in the user's own folder. `spawnAndCollect` /
// `stripAnsi` / `tailLines` are copied from dsImport/bundlerRunner.ts.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { buildChildEnv } from '../childEnv.js';
import { log } from '../log.js';
import { isWorkerCopy } from '../workerCopies.js';
import { resolveInside } from '../pathInside.js';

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

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn' | 'bun';

const PACKAGE_MANAGERS: readonly PackageManagerName[] = ['npm', 'pnpm', 'yarn', 'bun'];

/** What to add so Statecraft knows the package manager. Matches the daemon's wording. */
export const PACKAGE_MANAGER_MISSING_FIX =
  'Add `install.packageManager: pnpm` (or npm, yarn, bun) to statecraft.yaml, or set `packageManager` in package.json.';

/**
 * The package manager the repository declares. It comes from, in order:
 *
 * 1. `install.installCommand` or `install.packageManager` in statecraft.yaml.
 * 2. The `packageManager` field in package.json, for example `yarn@4.5.0`.
 *
 * Lockfiles are never read, and there is no default.
 */
export interface DeclaredPackageManager {
  /** Absent only when `install.installCommand` is set and does not start with a package manager. */
  pm?: PackageManagerName;
  /** The version declared with the package manager, such as `4.5.0`. */
  version?: string;
  /** `install.installCommand`, run as written. */
  installCommand?: string;
  /** Where the install runs: the repository root joined with `install.installCwd`. */
  installCwd: string;
}

export type PackageManagerResolution =
  | { ok: true; declared: DeclaredPackageManager }
  /** `outside` is true when `install.installCwd` leads outside the repository. */
  | { ok: false; message: string; outside?: true };

function parsePmSpec(raw: unknown): { pm: PackageManagerName; version?: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  // Corepack accepts a `+sha512.…` integrity suffix after the version.
  const spec = raw.trim().split('+')[0] ?? '';
  const at = spec.indexOf('@');
  const name = (at === -1 ? spec : spec.slice(0, at)).trim().toLowerCase();
  const version = at === -1 ? undefined : spec.slice(at + 1).trim() || undefined;
  return (PACKAGE_MANAGERS as readonly string[]).includes(name)
    ? { pm: name as PackageManagerName, version }
    : undefined;
}

async function readManifestInstall(repoRoot: string): Promise<Record<string, unknown>> {
  for (const name of ['statecraft.yaml', 'statecraft.yml']) {
    let text: string;
    try {
      text = await fs.readFile(path.join(repoRoot, name), 'utf8');
    } catch {
      continue;
    }
    try {
      const doc = parseYaml(text) as { install?: unknown } | null;
      const install = doc?.install;
      return install && typeof install === 'object' ? (install as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** Read the declared package manager for `repoRoot`. Fails with a message that names the folder. */
export async function resolveDeclaredPackageManager(repoRoot: string): Promise<PackageManagerResolution> {
  const install = await readManifestInstall(repoRoot);
  const cwdRel = typeof install.installCwd === 'string' && install.installCwd.trim() ? install.installCwd.trim() : '.';
  // The install writes into this folder, so it must be inside the copy.
  const installCwd = resolveInside(repoRoot, cwdRel);
  if (!installCwd) {
    return {
      ok: false,
      outside: true,
      message: `install.installCwd in statecraft.yaml is "${cwdRel}", which is not a folder inside ${repoRoot}. Verify installs packages only inside the copy, so nothing was installed.`,
    };
  }
  const installCommand =
    typeof install.installCommand === 'string' && install.installCommand.trim()
      ? install.installCommand.trim()
      : undefined;

  const fromYaml = parsePmSpec(install.packageManager);
  if (fromYaml) return { ok: true, declared: { ...fromYaml, installCommand, installCwd } };

  let fromPackageJson: ReturnType<typeof parsePmSpec>;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(installCwd, 'package.json'), 'utf8')) as {
      packageManager?: unknown;
    };
    fromPackageJson = parsePmSpec(pkg.packageManager);
  } catch {
    fromPackageJson = undefined;
  }
  if (fromPackageJson) return { ok: true, declared: { ...fromPackageJson, installCommand, installCwd } };

  if (installCommand) {
    // The command names the package manager the scripts run with, for
    // example `yarn install --immutable` or `corepack pnpm install`.
    const words = installCommand.split(/\s+/);
    const first = words[0] === 'corepack' ? words[1] : words[0];
    return { ok: true, declared: { ...parsePmSpec(first), installCommand, installCwd } };
  }

  return {
    ok: false,
    message: `Statecraft does not know which package manager ${installCwd} uses. It does not guess from lockfiles. ${PACKAGE_MANAGER_MISSING_FIX}`,
  };
}

/**
 * How to run the declared package manager. pnpm and Yarn run through
 * Corepack, so a version pinned in package.json or statecraft.yaml is the one
 * that runs, and a repo that runs Yarn through `yarnPath` works with no
 * global `yarn`. npm ships with Node. Bun has no Corepack support.
 */
export function packageManagerCommand(declared: DeclaredPackageManager & { pm: PackageManagerName }): {
  bin: string;
  prefix: string[];
} {
  if (declared.pm === 'pnpm' || declared.pm === 'yarn') {
    return { bin: 'corepack', prefix: [declared.version ? `${declared.pm}@${declared.version}` : declared.pm] };
  }
  return { bin: declared.pm, prefix: [] };
}

/**
 * The arguments that install packages without running their lifecycle
 * scripts, which are arbitrary code. Yarn 2 and later reject
 * `--ignore-scripts` and use `--mode=skip-build` for the same thing.
 */
export function installArgsFor(pm: PackageManagerName, yarnMajor: number | undefined): string[] {
  switch (pm) {
    case 'npm':
      return ['install', '--no-audit', '--no-fund', '--ignore-scripts'];
    case 'yarn':
      return yarnMajor !== undefined && yarnMajor >= 2 ? ['install', '--mode=skip-build'] : ['install', '--ignore-scripts'];
    default:
      return ['install', '--ignore-scripts'];
  }
}

function majorOf(version: string | undefined): number | undefined {
  const major = Number.parseInt(version?.trim().split('.')[0] ?? '', 10);
  return Number.isFinite(major) ? major : undefined;
}

/**
 * Whether `dir` is, or is inside, a clone or folder copy this worker made.
 * Verify installs packages only there, so it never writes into the user's own
 * folder, even one that is under the system temp folder.
 */
export async function isTemporaryCopy(dir: string): Promise<boolean> {
  return isWorkerCopy(dir);
}

// Record which package-manager build is about to run, before it runs. The
// version can come from corepack's Last Known Good file rather than the repo,
// so when a bad release crashed inside its own code the only trace of which
// version had run was a path in a stack frame. Best-effort: a failure to probe
// must never block the install that follows.
async function probePackageManagerVersion(bin: string, prefix: string[], cwd: string): Promise<string | undefined> {
  try {
    const res = await spawnAndCollect(bin, [...prefix, '--version'], cwd, 30_000);
    const v = res.kind === 'ok' && res.exitCode === 0 ? res.stdout.trim().split('\n').pop() : undefined;
    log.info(`[verify] package manager: ${[bin, ...prefix].join(' ')} ${v ?? '(version unknown)'}`);
    return v;
  } catch {
    log.info(`[verify] package manager: ${[bin, ...prefix].join(' ')} (version probe failed)`);
    return undefined;
  }
}

/** What to add so Statecraft knows how to check a change. */
export const VERIFY_COMMAND_MISSING_FIX =
  'Add `install.verifyCommand` to statecraft.yaml, for example `pnpm run typecheck`, or pass a verify command with the handoff.';

/**
 * The commands verify runs. They come from, in order:
 *
 * 1. The verify command passed with the handoff.
 * 2. `install.verifyCommand` in statecraft.yaml.
 *
 * Statecraft never picks commands from package.json script names or from
 * which config files exist. With nothing declared, verify runs nothing.
 */
export async function declaredVerifyCommands(repoRoot: string, overrideCommands?: string[]): Promise<string[]> {
  const fromOverride = (overrideCommands ?? []).map((c) => c.trim()).filter(Boolean);
  if (fromOverride.length > 0) return fromOverride;
  const install = await readManifestInstall(repoRoot);
  const cmd = typeof install.verifyCommand === 'string' ? install.verifyCommand.trim() : '';
  return cmd ? [cmd] : [];
}

// Turn a declared command into an argv for spawn. Declared commands are
// arbitrary shell strings, so route them through `sh -c`.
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

  // Verify installs packages, so it runs only in a clone or folder copy.
  if (!(await isTemporaryCopy(repoRoot))) {
    return {
      ok: false,
      phase: 'install',
      classifiedError: 'not_a_copy',
      hint: `Verify installs packages only in a clone or copy of the repository that Statecraft made. ${repoRoot} is not one, so nothing was installed.`,
    };
  }

  // With no declared command there is nothing to check, so skip the install too.
  const verifyCommands = await declaredVerifyCommands(repoRoot, overrideCommands);
  if (verifyCommands.length === 0) {
    return {
      ok: true,
      phase: 'none',
      hint: `Statecraft did not check the change, because no verify command is declared. ${VERIFY_COMMAND_MISSING_FIX}`,
    };
  }

  const resolved = await resolveDeclaredPackageManager(repoRoot);
  if (!resolved.ok) {
    return {
      ok: false,
      phase: 'install',
      classifiedError: resolved.outside ? 'not_a_copy' : 'package_manager_not_set',
      hint: resolved.message,
    };
  }
  const { declared } = resolved;
  if (!(await isTemporaryCopy(declared.installCwd))) {
    return {
      ok: false,
      phase: 'install',
      classifiedError: 'not_a_copy',
      hint: `Verify installs packages only in a clone or copy of the repository that Statecraft made. ${declared.installCwd} is not one, so nothing was installed.`,
    };
  }
  const pm = declared.pm;
  const runner = pm ? packageManagerCommand({ ...declared, pm }) : undefined;

  // 1. Install. Needed because the clone has no node_modules. A declared
  //    `install.installCommand` runs as written. Otherwise the package
  //    manager installs without the project's lifecycle scripts, which are
  //    arbitrary code.
  let installBin: string;
  let installArgs: string[];
  let installLabel: string;
  if (declared.installCommand) {
    ({ bin: installBin, args: installArgs } = shellArgv(declared.installCommand));
    installLabel = declared.installCommand;
  } else {
    // `resolveDeclaredPackageManager` sets `pm` whenever there is no install command.
    const { bin, prefix } = runner!;
    const probed = await probePackageManagerVersion(bin, prefix, declared.installCwd);
    const yarnMajor = pm === 'yarn' ? majorOf(declared.version) ?? majorOf(probed) : undefined;
    installBin = bin;
    installArgs = [...prefix, ...installArgsFor(pm!, yarnMajor)];
    installLabel = [bin, ...installArgs].join(' ');
  }
  const install = await spawnAndCollect(installBin, installArgs, declared.installCwd, INSTALL_TIMEOUT_MS, signal);
  if (install.kind === 'cancelled') return { ok: false, phase: 'install', classifiedError: 'cancelled' };
  if (install.kind === 'timeout') {
    return { ok: false, phase: 'install', classifiedError: 'install_timeout', hint: 'Dependency install exceeded the time budget.' };
  }
  if (install.kind === 'spawn_failed') {
    return { ok: false, phase: 'install', classifiedError: 'pm_missing', hint: `Could not run \`${installLabel}\`: ${install.message}` };
  }
  if (install.exitCode !== 0) {
    return {
      ok: false,
      phase: 'install',
      classifiedError: 'install_failed',
      hint: `\`${installLabel}\` exited ${install.exitCode}. The repo may pin a package manager or Node version this environment lacks.`,
      stderrTail: tailLines(install.stderr || install.stdout, 40),
    };
  }

  // 2. Build the command list from the declared commands only.
  const commands = verifyCommands.map((cmd) => ({ phase: 'command' as const, ...shellArgv(cmd), label: cmd }));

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
