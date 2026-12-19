// Verify the agent's generated code against the repo's own toolchain (issue
// #186). Runs the package manager the repo declares to install deps, without
// lifecycle scripts by default since they are arbitrary code, then the verify
// commands the repo or the handoff declares, returning the first failure
// classified. With no declared command it skips, and installs nothing. It runs
// only in a temporary clone or copy, never in the user's own folder.
//
// The package manager and the Node follow the daemon's rules: Corepack only
// when it is needed and installed, and the `node:` block's version, run
// through its manager when one is named. A missing tool stops verify with a
// message, and with the command that installs it when there is one. Verify
// never installs Corepack or Node itself. `spawnAndCollect` /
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
  /**
   * A command that fixes a missing tool, for the person to run on the machine
   * that runs the Statecraft worker. Verify never runs it.
   */
  setupCommand?: VerifySetupCommand;
}

/**
 * A command verify needs run first. `folder` is the install folder, relative
 * to the repository root (`.` for the root). It is relative because verify
 * runs in a temporary copy that is gone by the time the person reads it.
 */
export interface VerifySetupCommand {
  command: string;
  reason: string;
  folder?: string;
}

/** Add the install folder to a result's setup command, relative to the repository root. */
export function withSetupFolder(result: VerifyResult, repoRoot: string, installCwd: string): VerifyResult {
  if (!result.setupCommand) return result;
  const folder = path.relative(repoRoot, installCwd).split(path.sep).join('/') || '.';
  return { ...result, setupCommand: { ...result.setupCommand, folder } };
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
  /** Which declaration named the package manager. */
  source: 'statecraft.yaml' | 'package.json' | 'installCommand';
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

async function readManifestBlock(repoRoot: string, key: 'install' | 'node'): Promise<Record<string, unknown> | undefined> {
  for (const name of ['statecraft.yaml', 'statecraft.yml']) {
    let text: string;
    try {
      text = await fs.readFile(path.join(repoRoot, name), 'utf8');
    } catch {
      continue;
    }
    try {
      const doc = parseYaml(text) as Record<string, unknown> | null;
      const block = doc?.[key];
      return block && typeof block === 'object' ? (block as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function readManifestInstall(repoRoot: string): Promise<Record<string, unknown>> {
  return (await readManifestBlock(repoRoot, 'install')) ?? {};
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
  if (fromYaml) return { ok: true, declared: { ...fromYaml, installCommand, installCwd, source: 'statecraft.yaml' } };

  let fromPackageJson: ReturnType<typeof parsePmSpec>;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(installCwd, 'package.json'), 'utf8')) as {
      packageManager?: unknown;
    };
    fromPackageJson = parsePmSpec(pkg.packageManager);
  } catch {
    fromPackageJson = undefined;
  }
  if (fromPackageJson) {
    return { ok: true, declared: { ...fromPackageJson, installCommand, installCwd, source: 'package.json' } };
  }

  if (installCommand) {
    // The command names the package manager the scripts run with, for
    // example `yarn install --immutable` or `corepack pnpm install`.
    const words = installCommand.split(/\s+/);
    const first = words[0] === 'corepack' ? words[1] : words[0];
    return { ok: true, declared: { ...parsePmSpec(first), installCommand, installCwd, source: 'installCommand' } };
  }

  return {
    ok: false,
    message: `Statecraft does not know which package manager ${installCwd} uses. It does not guess from lockfiles. ${PACKAGE_MANAGER_MISSING_FIX}`,
  };
}

/** The command that installs Corepack. The same as `COREPACK_INSTALL` in `daemon/core/src/setup_command.rs`. */
export const COREPACK_INSTALL = 'npm install -g corepack';

export type PackageManagerRunner =
  | { ok: true; bin: string; prefix: string[] }
  | { ok: false; result: VerifyResult };

/**
 * How to run the declared package manager. The rules match the daemon's
 * `resolve_toolchain` and `preflight_package_manager`:
 *
 * - `install.packageManager` with a version runs `corepack <pm>@<version>`.
 *   Bun has no Corepack support, so it runs `bun`.
 * - `install.packageManager` with no version runs the binary itself.
 * - The `packageManager` field in package.json runs through Corepack when
 *   Corepack runs, so the pinned version runs. Otherwise it runs the binary.
 * - pnpm or Yarn whose binary does not run goes through Corepack.
 * - npm ships with Node, so it runs as it is unless a version is declared.
 *
 * When Corepack is needed and does not run, verify stops and offers
 * `npm install -g corepack`. It never installs Corepack itself.
 *
 * `runs(bin)` reports whether `<bin> --version` succeeds under the Node the
 * build uses. It is only called when the answer changes the choice.
 */
export async function choosePackageManagerRunner(
  declared: DeclaredPackageManager & { pm: PackageManagerName },
  runs: (bin: string) => Promise<boolean>,
): Promise<PackageManagerRunner> {
  const { pm, version, installCwd } = declared;
  const corepack = (): { ok: true; bin: string; prefix: string[] } => ({
    ok: true,
    bin: 'corepack',
    prefix: [version ? `${pm}@${version}` : pm],
  });
  const corepackMissing = (why: string): PackageManagerRunner => ({
    ok: false,
    result: {
      ok: false,
      phase: 'install',
      classifiedError: 'corepack_missing',
      hint: `${installCwd} uses ${pm}. ${why} Corepack is not installed for the Node this check uses, and Statecraft does not install it without asking. Run \`${COREPACK_INSTALL}\` on the machine that runs the Statecraft worker, then verify again.`,
      setupCommand: { command: COREPACK_INSTALL, reason: `${pm} runs through Corepack, and Corepack is not installed.` },
    },
  });
  const bare = { ok: true as const, bin: pm, prefix: [] };

  if (pm === 'bun') {
    if (await runs('bun')) return bare;
    return {
      ok: false,
      result: {
        ok: false,
        phase: 'install',
        classifiedError: 'pm_missing',
        hint: `${installCwd} uses Bun, and \`bun\` does not run on the machine that runs the Statecraft worker. Install Bun there, then verify again.`,
      },
    };
  }

  if (declared.source === 'statecraft.yaml' && version) {
    if (await runs('corepack')) return corepack();
    return corepackMissing(`statecraft.yaml asks for ${pm}@${version}, which runs through Corepack.`);
  }
  if (pm === 'npm') return bare;
  if (declared.source === 'package.json' && (await runs('corepack'))) return corepack();
  if (await runs(pm)) return bare;
  if (await runs('corepack')) return corepack();
  return corepackMissing(`\`${pm}\` does not run, so Statecraft would run it through Corepack.`);
}

// -- Node ---------------------------------------------------------------------

export type VersionManagerName = 'nvm' | 'fnm' | 'volta';

/** The `node:` block of statecraft.yaml. See `NodeBlock` in `daemon/core/src/node_manager.rs`. */
export interface NodeBlock {
  manager?: VersionManagerName;
  version: string;
}

/**
 * Read and check the `node:` block, with the daemon's rules. `version` is
 * required. `manager` is optional. With a manager the version must be exact
 * (`22.12.0`). Without one, `22` or `22.12` is accepted too.
 */
export async function readNodeBlock(
  repoRoot: string,
): Promise<{ ok: true; node?: NodeBlock } | { ok: false; message: string }> {
  const raw = await readManifestBlock(repoRoot, 'node');
  if (!raw) return { ok: true };
  // YAML reads an unquoted `22.10` as the number 22.1, so a number is refused.
  if (typeof raw.version === 'number') {
    return {
      ok: false,
      message: `Put \`node.version\` in statecraft.yaml in quotes, such as \`version: "22.12.0"\`. YAML reads an unquoted version as a number and can drop digits, so 22.10 becomes 22.1. This one was read as ${raw.version}.`,
    };
  }
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  const managerRaw = typeof raw.manager === 'string' ? raw.manager.trim().toLowerCase() : '';
  if (!version) {
    return { ok: false, message: 'The `node:` block in statecraft.yaml needs `version`, for example `node: { version: 22.12.0 }`.' };
  }
  if (managerRaw && !['nvm', 'fnm', 'volta'].includes(managerRaw)) {
    return { ok: false, message: `\`node.manager\` in statecraft.yaml must be nvm, fnm or volta. It is "${managerRaw}".` };
  }
  const exact = managerRaw ? /^\d+\.\d+\.\d+$/ : /^\d+(\.\d+){0,2}$/;
  if (!exact.test(version)) {
    return {
      ok: false,
      message: `\`node.version\` in statecraft.yaml must be a version such as 22.12.0${managerRaw ? '' : ', 22.12 or 22'}. It is "${version}".`,
    };
  }
  return { ok: true, node: { version, ...(managerRaw ? { manager: managerRaw as VersionManagerName } : {}) } };
}

/** `22.12.0` matches `22.12.0`, `22.12` and `22`. The same as the daemon's `node_versions_match`. */
export function nodeVersionsMatch(required: string, actual: string): boolean {
  const req = required.replace(/^v/, '').split('.');
  const act = actual.replace(/^v/, '').split('.');
  return req.length <= act.length && req.every((part, i) => part === act[i]);
}

/** The command that installs `version` with `manager`. The same as the daemon's `install_command`. */
export function nodeInstallCommand(manager: VersionManagerName, version: string): string {
  switch (manager) {
    case 'fnm':
      return `fnm install ${version}`;
    case 'volta':
      return `volta fetch node@${version}`;
    case 'nvm':
      return `nvm install ${version}`;
  }
}

export type NodeChoice =
  | { ok: true; manager?: VersionManagerName; version?: string }
  | { ok: false; result: VerifyResult };

/**
 * Which Node verify runs under, with the daemon's `choose_node` rules for the
 * `node:` block. The Node on PATH is used when it is the block's version, or
 * when there is no block. Otherwise the block's manager runs the version, but
 * only when it is already installed. Statecraft never installs Node.
 *
 * `installed()` asks the manager. It is only called when the manager is used.
 * It returns an error message when the manager cannot be run.
 */
export async function chooseVerifyNode(
  node: NodeBlock | undefined,
  running: string | undefined,
  installed: (manager: VersionManagerName, version: string) => Promise<boolean | { error: string }>,
): Promise<NodeChoice> {
  if (!node) return { ok: true };
  if (running && nodeVersionsMatch(node.version, running)) return { ok: true };
  const runningText = running ? `Node ${running}` : 'not found';
  if (!node.manager) {
    return {
      ok: false,
      result: {
        ok: false,
        phase: 'install',
        classifiedError: 'node_version_mismatch',
        hint: `statecraft.yaml \`node.version\` asks for Node ${node.version}. The \`node\` on PATH on the machine that runs the Statecraft worker is ${runningText}. With no \`node.manager\`, verify uses the Node on PATH and does not switch or install Node. Make Node ${node.version} the \`node\` on PATH, change \`node.version\`, or add \`manager: nvm\`, \`fnm\` or \`volta\` to the \`node:\` block.`,
      },
    };
  }
  const answer = await installed(node.manager, node.version);
  if (answer === true) return { ok: true, manager: node.manager, version: node.version };
  if (answer === false) {
    const command = nodeInstallCommand(node.manager, node.version);
    return {
      ok: false,
      result: {
        ok: false,
        phase: 'install',
        classifiedError: 'node_not_installed',
        hint: `statecraft.yaml asks for Node ${node.version} through ${node.manager}. ${node.manager} does not have it installed, and Statecraft does not install Node without asking. Run \`${command}\` on the machine that runs the Statecraft worker, then verify again.`,
        setupCommand: { command, reason: `statecraft.yaml asks for Node ${node.version} through ${node.manager}, and it is not installed.` },
      },
    };
  }
  return {
    ok: false,
    result: {
      ok: false,
      phase: 'install',
      classifiedError: 'node_manager_missing',
      hint: `statecraft.yaml names ${node.manager} in \`node.manager\`, but ${node.manager} cannot be run: ${answer.error}. Install ${node.manager}, or change \`node.manager\` to the version manager you use.`,
    },
  };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const NVM_LOAD = 'export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"; . "$NVM_DIR/nvm.sh" >/dev/null';

/**
 * Run `bin args` under the Node `choice` names. With no manager it runs as it
 * is. None of these commands download Node: `fnm exec` and `nvm use` fail on
 * a missing version, and `volta run` is only reached after `volta list`
 * showed the version is installed.
 */
export function wrapForNode(choice: { manager?: VersionManagerName; version?: string }, bin: string, args: string[]): {
  bin: string;
  args: string[];
} {
  const { manager, version } = choice;
  if (!manager || !version) return { bin, args };
  switch (manager) {
    case 'fnm':
      return { bin: 'fnm', args: ['exec', '--using', version, '--', bin, ...args] };
    case 'volta':
      return { bin: 'volta', args: ['run', '--node', version, '--', bin, ...args] };
    case 'nvm':
      return {
        bin: 'bash',
        args: ['-lc', `set -e; ${NVM_LOAD}; nvm use ${shellQuote(version)} >/dev/null; exec "$@"`, 'statecraft-node-wrap', bin, ...args],
      };
  }
}

/** Ask a version manager whether it has `version`, with commands that never download. */
async function managerHasVersion(manager: VersionManagerName, version: string, cwd: string): Promise<boolean | { error: string }> {
  const listed = (out: string, token: string) => out.split('\n').some((l) => l.trim().split(/\s+/).includes(token));
  if (manager === 'fnm') {
    const res = await spawnAndCollect('fnm', ['list'], cwd, 30_000);
    if (res.kind === 'spawn_failed') return { error: `\`fnm list\` could not start: ${res.message}` };
    if (res.kind !== 'ok' || res.exitCode !== 0) return { error: '`fnm list` failed' };
    return listed(res.stdout, `v${version}`);
  }
  if (manager === 'volta') {
    const listVolta = async (): Promise<boolean | { error: string }> => {
      const res = await spawnAndCollect('volta', ['list', 'node', '--format', 'plain'], cwd, 30_000);
      if (res.kind === 'spawn_failed') return { error: `\`volta list\` could not start: ${res.message}` };
      if (res.kind !== 'ok' || res.exitCode !== 0) return { error: '`volta list` failed' };
      return listed(res.stdout, `node@${version}`);
    };
    const have = await listVolta();
    // Opt-in for the team-server container image only, where nobody can run
    // an install command by hand: fetch an exact pinned version on demand.
    // `volta fetch` downloads it without changing any default.
    if (have === false && process.env.STATECRAFT_NODE_AUTO_FETCH === '1' && /^\d+\.\d+\.\d+$/.test(version)) {
      const fetched = await spawnAndCollect('volta', ['fetch', `node@${version}`], cwd, 300_000);
      if (fetched.kind === 'ok' && fetched.exitCode === 0) return listVolta();
    }
    return have;
  }
  const script = `${NVM_LOAD} || exit 3; nvm which ${shellQuote(version)} >/dev/null 2>&1`;
  const res = await spawnAndCollect('bash', ['-c', script], cwd, 30_000);
  if (res.kind === 'spawn_failed') return { error: `bash could not start: ${res.message}` };
  if (res.kind !== 'ok') return { error: '`nvm which` did not finish' };
  if (res.exitCode === 3) return { error: 'nvm.sh is not in $NVM_DIR or ~/.nvm' };
  return res.exitCode === 0;
}

/** `node --version` in `cwd`, so a Volta pin in the folder's package.json applies. */
async function runningNodeVersion(cwd: string): Promise<string | undefined> {
  const res = await spawnAndCollect('node', ['--version'], cwd, 30_000);
  if (res.kind !== 'ok' || res.exitCode !== 0) return undefined;
  return res.stdout.trim().replace(/^v/, '') || undefined;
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
async function probePackageManagerVersion(
  run: { bin: string; args: string[] },
  label: string,
  cwd: string,
): Promise<string | undefined> {
  try {
    const res = await spawnAndCollect(run.bin, [...run.args, '--version'], cwd, 30_000);
    const v = res.kind === 'ok' && res.exitCode === 0 ? res.stdout.trim().split('\n').pop() : undefined;
    log.info(`[verify] package manager: ${label} ${v ?? '(version unknown)'}`);
    return v;
  } catch {
    log.info(`[verify] package manager: ${label} (version probe failed)`);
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

  // The Node every command runs under, from the `node:` block.
  const nodeBlock = await readNodeBlock(repoRoot);
  if (!nodeBlock.ok) {
    return { ok: false, phase: 'install', classifiedError: 'node_block_invalid', hint: nodeBlock.message };
  }
  const nodeChoice = await chooseVerifyNode(
    nodeBlock.node,
    nodeBlock.node ? await runningNodeVersion(declared.installCwd) : undefined,
    (manager, version) => managerHasVersion(manager, version, declared.installCwd),
  );
  if (!nodeChoice.ok) return withSetupFolder(nodeChoice.result, repoRoot, declared.installCwd);
  const underNode = (bin: string, args: string[]) => wrapForNode(nodeChoice, bin, args);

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
    const runner = await choosePackageManagerRunner({ ...declared, pm: pm! }, async (bin) => {
      const probe = underNode(bin, ['--version']);
      const res = await spawnAndCollect(probe.bin, probe.args, declared.installCwd, 30_000);
      return res.kind === 'ok' && res.exitCode === 0;
    });
    if (!runner.ok) return withSetupFolder(runner.result, repoRoot, declared.installCwd);
    const { bin, prefix } = runner;
    const probed = await probePackageManagerVersion(underNode(bin, prefix), [bin, ...prefix].join(' '), declared.installCwd);
    const yarnMajor = pm === 'yarn' ? majorOf(declared.version) ?? majorOf(probed) : undefined;
    installBin = bin;
    installArgs = [...prefix, ...installArgsFor(pm!, yarnMajor)];
    installLabel = [bin, ...installArgs].join(' ');
  }
  const wrappedInstall = underNode(installBin, installArgs);
  const install = await spawnAndCollect(wrappedInstall.bin, wrappedInstall.args, declared.installCwd, INSTALL_TIMEOUT_MS, signal);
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
  const commands = verifyCommands.map((cmd) => {
    const { bin, args } = shellArgv(cmd);
    return { phase: 'command' as const, ...underNode(bin, args), label: cmd };
  });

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
