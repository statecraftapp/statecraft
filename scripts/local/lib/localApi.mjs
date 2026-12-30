// Local-only `/local/*` HTTP endpoints for browser-based folder picking/serving/
// apply, sync-folder management, setup commands, and local coding-agent runs.
// Never mounted in `--server` mode.
//
// Serving, binding, and apply shell out to `statecraft local …` so deny-lists,
// gitignore pruning, `folder-sources.json`, and write-scope checks stay in Rust.
//
// Security boundary against cross-origin sites hitting 127.0.0.1: requires the
// editor `Host` (checked in `startStaticServer`), exact `Origin`,
// `Authorization: Bearer <signInSecret>`, and `Content-Type: application/json`.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { gitHostOptions, parseRepoAddress } from './gitAddress.mjs';
import { stopProcessGroup } from './processGroup.mjs';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_ENTRIES = 2000;
const MAX_HINT_INSPECTIONS = 250;
const SERVE_START_TIMEOUT_MS = 30_000;
const MAX_SETUP_OUTPUT_LINES = 500;
// Finished setup command runs kept for the page to read. Older ones are removed.
const MAX_FINISHED_SETUP_RUNS = 20;
const SETUP_RUN_ID = /^[a-f0-9]{32}$/;
// How long a cancelled setup command's process group has to exit after
// SIGTERM before it gets SIGKILL. The desktop app uses the same time
// (`SETUP_STOP_GRACE` in `daemon/core/src/setup_command.rs`).
const SETUP_STOP_GRACE_MS = 3000;
const RUN_KINDS = new Set(['journey', 'designSystem', 'componentImport', 'designSystemPreview']);
// Backend document ids: lowercase base32.
const RUN_ID = /^[a-z0-9]{16,64}$/;
// The manifest a folder import keeps in `<cache>/ds-build/<runId>/` when its
// build stops with a command to run. The same name as
// `IMPORT_SETUP_MANIFEST` in `daemon/core/src/setup_command.rs`.
const IMPORT_SETUP_MANIFEST = 'setup-manifest.yaml';
const LIVE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const MANIFEST_FILE_RE = /\.ya?ml$/i;
const STATECRAFT_YAML_RE = /^statecraft\.ya?ml$/i;
// Worker runs whose model part the coding agent carries out. They need no
// folder: the worker runs every tool. See `is_worker_task` in
// daemon/core/src/local_agent_run.rs.
const WORKER_TASK_KINDS = new Set(['component_import', 'trace', 'figma_import', 'proposal', 'export', 'pr_review']);
const DEV_ROOT_CANDIDATES = ['Code', 'code', 'Projects', 'projects', 'Developer', 'src', 'repos', 'workspace', 'github'];

class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function secretMatches(header, secret) {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new ApiError(400, 'Request body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function expandHome(input) {
  const home = os.homedir();
  const p = (input ?? '').trim();
  if (!p || p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

async function inspectDirHints(dirPath) {
  try {
    const names = new Set(await fs.promises.readdir(dirPath));
    return {
      hasManifest: names.has('statecraft.yaml') || names.has('statecraft.yml'),
      hasPackageJson: names.has('package.json'),
      hasGit: names.has('.git'),
    };
  } catch {
    return { hasManifest: false, hasPackageJson: false, hasGit: false };
  }
}

async function discoverQuickRoots(home) {
  const roots = [{ label: 'Home', path: home }];
  const seen = new Set([home]);
  const tryAdd = async (label, candidate) => {
    try {
      const real = await fs.promises.realpath(candidate);
      if (seen.has(real)) return false;
      const st = await fs.promises.stat(real);
      if (!st.isDirectory()) return false;
      seen.add(real);
      roots.push({ label, path: real });
      return true;
    } catch {
      return false;
    }
  };

  let devCount = 0;
  for (const name of DEV_ROOT_CANDIDATES) {
    if (devCount >= 3) break;
    if (await tryAdd(name, path.join(home, name))) devCount += 1;
  }
  await tryAdd('Desktop', path.join(home, 'Desktop'));
  await tryAdd('Documents', path.join(home, 'Documents'));
  const cwd = process.cwd();
  if (cwd && cwd !== home) {
    await tryAdd(path.basename(cwd) || 'Working dir', cwd);
  }
  return roots;
}

async function listFolders({ path: input, showHidden, includeManifestFiles }) {
  const target = expandHome(input);
  if (!path.isAbsolute(target)) {
    throw new ApiError(400, 'Enter a full path, starting with / or ~');
  }
  let real;
  try {
    real = await fs.promises.realpath(target);
  } catch {
    throw new ApiError(404, `There is no folder at ${target}`);
  }
  let dirents;
  try {
    const st = await fs.promises.stat(real);
    if (!st.isDirectory()) throw new ApiError(400, `${real} is a file, not a folder`);
    dirents = await fs.promises.readdir(real, { withFileTypes: true });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(403, `Statecraft cannot open ${real}. Your computer may need to give it permission.`);
  }
  const presentNames = new Set(dirents.map((d) => d.name));
  const currentHints = {
    hasManifest: presentNames.has('statecraft.yaml') || presentNames.has('statecraft.yml'),
    hasPackageJson: presentNames.has('package.json'),
    hasGit: presentNames.has('.git'),
  };

  const dirNames = [];
  const manifestFiles = [];
  let hidden = 0;
  for (const d of dirents) {
    let isDir = d.isDirectory();
    let isFile = d.isFile();
    if (!isDir && !isFile && d.isSymbolicLink()) {
      const st = await fs.promises.stat(path.join(real, d.name)).catch(() => null);
      isDir = Boolean(st?.isDirectory());
      isFile = Boolean(st?.isFile());
    }
    if (isDir) {
      if (d.name.startsWith('.') && !showHidden) {
        hidden += 1;
        continue;
      }
      dirNames.push(d.name);
    } else if (includeManifestFiles && isFile && MANIFEST_FILE_RE.test(d.name)) {
      if (d.name.startsWith('.') && !showHidden) continue;
      manifestFiles.push(d.name);
    }
  }
  dirNames.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  manifestFiles.sort((a, b) => {
    const aPrimary = STATECRAFT_YAML_RE.test(a) ? 0 : 1;
    const bPrimary = STATECRAFT_YAML_RE.test(b) ? 0 : 1;
    return aPrimary - bPrimary || a.localeCompare(b, undefined, { sensitivity: 'base' });
  });

  const shownDirs = dirNames.slice(0, MAX_ENTRIES);
  const hintsList = await Promise.all(
    shownDirs.map((name, idx) =>
      idx < MAX_HINT_INSPECTIONS
        ? inspectDirHints(path.join(real, name))
        : Promise.resolve({ hasManifest: false, hasPackageJson: false, hasGit: false }),
    ),
  );

  const fileEntries = manifestFiles.map((name) => ({
    name,
    kind: 'file',
    isStatecraftYaml: STATECRAFT_YAML_RE.test(name),
  }));
  const dirEntries = shownDirs.map((name, idx) => ({
    name,
    kind: 'directory',
    ...hintsList[idx],
  }));

  const home = os.homedir();
  const roots = await discoverQuickRoots(home);
  return {
    path: real,
    parent: real === path.parse(real).root ? null : path.dirname(real),
    home,
    platform: process.platform,
    roots,
    currentHints,
    entries: [...fileEntries, ...dirEntries],
    truncated: dirNames.length > MAX_ENTRIES,
    hiddenCount: hidden,
  };
}

async function checkSyncFolder(input) {
  const target = expandHome(input);
  if (typeof input !== 'string' || !path.isAbsolute(target)) {
    throw new ApiError(400, 'Enter a full path, starting with / or ~');
  }
  let real;
  try {
    await fs.promises.mkdir(target, { recursive: true });
    real = await fs.promises.realpath(target);
  } catch {
    throw new ApiError(400, `Could not create or open folder at ${target}`);
  }
  const st = await fs.promises.stat(real).catch(() => null);
  if (!st?.isDirectory()) throw new ApiError(400, `${real} is not a folder`);
  if (real === path.parse(real).root || real === os.homedir()) {
    throw new ApiError(400, 'Choose a dedicated sync folder (for example ~/Statecraft), not your home or system root.');
  }
  return real;
}

async function checkManifestFile(input) {
  const target = expandHome(input);
  if (typeof input !== 'string' || !path.isAbsolute(target)) {
    throw new ApiError(400, 'Enter a full path to a statecraft.yaml file');
  }
  let real;
  try {
    real = await fs.promises.realpath(target);
  } catch {
    throw new ApiError(404, `No file or folder found at ${target}`);
  }
  const st = await fs.promises.stat(real).catch(() => null);
  if (st?.isDirectory()) {
    const yamlCandidate = path.join(real, 'statecraft.yaml');
    const ymlCandidate = path.join(real, 'statecraft.yml');
    if (fs.existsSync(yamlCandidate)) return fs.promises.realpath(yamlCandidate);
    if (fs.existsSync(ymlCandidate)) return fs.promises.realpath(ymlCandidate);
    throw new ApiError(400, `No statecraft.yaml found inside ${real}`);
  }
  if (!st?.isFile() || !MANIFEST_FILE_RE.test(path.basename(real))) {
    throw new ApiError(400, 'Choose a .yaml or .yml manifest file');
  }
  return real;
}

function spawnCapture(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', (error) => resolve({ code: null, out, err, error }));
    child.on('exit', (code) => resolve({ code, out, err, error: null }));
  });
}

async function runNativeOsPicker(mode) {
  if (process.env.STATECRAFT_NATIVE_PICKER_FALLBACK === '1') {
    throw new ApiError(501, 'Native OS picker disabled', 'NO_NATIVE_PICKER');
  }
  const mocked = process.env.STATECRAFT_MOCK_NATIVE_PICK;
  if (typeof mocked === 'string' && mocked.length > 0) {
    if (mocked === 'CANCELLED') return { cancelled: true, rawPath: null };
    return { cancelled: false, rawPath: mocked };
  }

  const prompt =
    mode === 'manifest-file'
      ? 'Choose a statecraft.yaml'
      : mode === 'sync-folder'
        ? 'Choose Statecraft sync folder'
        : 'Choose a project folder';

  if (process.platform === 'darwin') {
    const chooseExpr =
      mode === 'manifest-file'
        ? `POSIX path of (choose file of type {"yaml", "yml", "public.yaml"} with prompt "${prompt}")`
        : `POSIX path of (choose folder with prompt "${prompt}")`;
    const frontmostScript = `tell application (path to frontmost application as text) to return ${chooseExpr}`;
    let res = await spawnCapture('osascript', ['-e', frontmostScript]);
    if (res.error) {
      throw new ApiError(500, `Could not open macOS file dialog: ${res.error.message}`);
    }
    if (res.code !== 0 && !res.err.includes('-128')) {
      res = await spawnCapture('osascript', ['-e', chooseExpr]);
    }
    if (res.code === 0) {
      const picked = res.out.trim().replace(/\/+$/, '') || '/';
      return { cancelled: false, rawPath: picked };
    }
    if (res.err.includes('-128')) {
      return { cancelled: true, rawPath: null };
    }
    throw new ApiError(400, res.err.trim() || 'File dialog closed without a selection');
  }

  if (process.platform === 'linux') {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new ApiError(501, 'No graphical display available for native picker', 'NO_NATIVE_PICKER');
    }
    const zenityArgs =
      mode === 'manifest-file'
        ? ['--file-selection', `--title=${prompt}`, '--file-filter=Statecraft YAML | *.yaml *.yml']
        : ['--file-selection', '--directory', `--title=${prompt}`];
    const zen = await spawnCapture('zenity', zenityArgs);
    if (!zen.error) {
      if (zen.code === 0) return { cancelled: false, rawPath: zen.out.trim() };
      return { cancelled: true, rawPath: null };
    }
    const kdArgs =
      mode === 'manifest-file'
        ? ['--title', prompt, '--getopenfilename', os.homedir(), '*.yaml *.yml']
        : ['--title', prompt, '--getexistingdirectory', os.homedir()];
    const kd = await spawnCapture('kdialog', kdArgs);
    if (!kd.error) {
      if (kd.code === 0) return { cancelled: false, rawPath: kd.out.trim() };
      return { cancelled: true, rawPath: null };
    }
    throw new ApiError(501, 'No native Linux file dialog found (zenity or kdialog)', 'NO_NATIVE_PICKER');
  }

  if (process.platform === 'win32') {
    const ps =
      mode === 'manifest-file'
        ? `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = '${prompt}'; $d.Filter = 'YAML (*.yaml;*.yml)|*.yaml;*.yml'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.FileName } else { exit 2 }`
        : `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '${prompt}'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath } else { exit 2 }`;
    const win = await spawnCapture('powershell', ['-NoProfile', '-Sta', '-Command', ps]);
    if (win.error) {
      throw new ApiError(501, 'Native Windows picker unavailable', 'NO_NATIVE_PICKER');
    }
    if (win.code === 0 && win.out.trim()) {
      return { cancelled: false, rawPath: win.out.trim() };
    }
    return { cancelled: true, rawPath: null };
  }

  throw new ApiError(501, 'Native OS picker unavailable on this platform', 'NO_NATIVE_PICKER');
}

// anyhow prints `Error: <message>` then a `Caused by:` block. The message the
// editor shows is the first line, plus the innermost cause when there is one.
function rustError(stderr) {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const head = lines.find((l) => l.startsWith('Error: '))?.slice('Error: '.length);
  const causeAt = lines.indexOf('Caused by:');
  const cause = causeAt >= 0 ? lines[lines.length - 1].replace(/^\d+:\s*/, '') : null;
  if (!head) return lines[lines.length - 1] ?? 'The folder could not be served';
  return cause && cause !== head ? `${head}: ${cause}` : head;
}

/**
 * @param {object} opts
 * @param {string} opts.editorOrigin    the only Origin allowed
 * @param {string} opts.signInSecret    the per-install local sign-in secret
 * @param {string} opts.backendUrl       backend URL for the serve process
 * @param {string} opts.bin             the `statecraft` binary
 * @param {object} opts.env             base environment for the serve process
 * @param {string} opts.logsDir
 * @param {string} [opts.cacheDir]      the worker's build cache, where a folder import keeps its manifest
 * @param {(msg: string) => void} opts.log
 * @param {number} [opts.agentStopGraceMs]  how long a cancelled agent has to exit before SIGKILL
 * @param {number} [opts.setupStopGraceMs]  how long a cancelled setup command has to exit before SIGKILL
 */
export function createLocalApi({
  editorOrigin,
  signInSecret,
  backendUrl,
  bin,
  env,
  logsDir,
  cacheDir,
  log,
  agentStopGraceMs = 5000,
  setupStopGraceMs = SETUP_STOP_GRACE_MS,
}) {
  // runId → the serve process for it. One at a time per run: a new grant
  // replaces the old one, so the old process could only fail to pair.
  const serving = new Map();
  // runId → { folder, kind }, so the design-system import's publish step can
  // serve the folder again without asking, and `folder-source/bind` can bind it
  // once publish completes. Kept for the life of this stack, like the desktop
  // app's; after a restart the editor asks again.
  const remembered = new Map();
  // runId → { runId, label, files, stdin } for an apply-mode serve waiting on
  // the user's explicit confirmation in the browser.
  const pendingApplies = new Map();
  // runId → { snapshot, child, stopping } for an in-app local coding-agent
  // import run. `stopping` is set once a cancel or shutdown starts stopping it.
  const agentRuns = new Map();
  // runId → { snapshot, child, cwd, stopping } for a setup command the user
  // chose to run from a build error, such as the folder's install command.
  // `stopping` is set once a cancel or shutdown starts stopping it.
  const setupRuns = new Map();

  const runBin = (args, extraEnv = {}, stdio = ['ignore', 'pipe', 'pipe'], options = {}) =>
    spawn(bin, args, {
      env: { ...env, ...extraEnv },
      stdio,
      ...options,
    });

  // Stop an agent run's process group: `run-agent`, the coding agent and
  // anything the agent started. Resolves once they have all exited.
  const stopAgentRun = (record) => {
    record.stopping ??= stopProcessGroup(record.proc, { graceMs: agentStopGraceMs });
    return record.stopping;
  };

  // Stop a setup command's process group: `run-setup-command`, the command
  // and anything the command started. Resolves once they have all exited.
  const stopSetupRun = (record) => {
    if (!record.child) return Promise.resolve();
    record.stopping ??= stopProcessGroup(record.child, { graceMs: setupStopGraceMs });
    return record.stopping;
  };

  const runShort = (args, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const child = runBin(args, extraEnv);
      let out = '';
      let err = '';
      // A character can be split between 2 chunks.
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('error', (e) => reject(new ApiError(500, `Could not run ${bin}: ${e.message}`)));
      child.on('exit', (code) => {
        if (code === 0) resolve(out.trim());
        else reject(new ApiError(400, rustError(err)));
      });
    });

  const check = (folder) => {
    if (typeof folder !== 'string' || !path.isAbsolute(expandHome(folder))) {
      return Promise.reject(new ApiError(400, 'Enter a full path, starting with / or ~'));
    }
    return runShort(['local', 'serve-folder', '--check', '--folder', expandHome(folder)]);
  };

  const resolveSource = async (designSystemId) => {
    const out = await runShort(['local', 'resolve-folder', '--design-system', designSystemId]);
    return out ? JSON.parse(out) : null;
  };

  const startServe = (runId, kind, folder) =>
    new Promise((resolve, reject) => {
      serving.get(runId)?.kill('SIGTERM');
      let logFd = fs.openSync(path.join(logsDir, 'folder-serve.log'), 'a');
      const closeLogFd = () => {
        if (logFd !== null) {
          try {
            fs.closeSync(logFd);
          } catch {
            // already closed
          }
          logFd = null;
        }
      };
      const child = runBin(
        ['local', 'serve-folder', '--run', runId, '--kind', kind, '--folder', folder, '--exit-with-parent'],
        { STATECRAFT_LOCAL_SIGNIN_SECRET: signInSecret, STATECRAFT_BACKEND_URL: backendUrl },
      );
      serving.set(runId, child);
      let settled = false;
      let stderr = '';
      const settle = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        settle(() => reject(new ApiError(504, 'The folder serve did not start in time')));
      }, SERVE_START_TIMEOUT_MS);
      child.stdout.on('data', (c) => {
        if (logFd !== null) fs.writeSync(logFd, c);
        if (String(c).split('\n').includes('serving')) {
          log(`Serving ${folder} to run ${runId}.`);
          settle(resolve);
        }
      });
      child.stderr.on('data', (c) => {
        if (logFd !== null) fs.writeSync(logFd, c);
        stderr += c;
      });
      child.on('error', (e) => {
        closeLogFd();
        if (serving.get(runId) === child) serving.delete(runId);
        settle(() => reject(new ApiError(500, `Could not run ${bin}: ${e.message}`)));
      });
      child.on('exit', (code, signal) => {
        closeLogFd();
        if (serving.get(runId) === child) serving.delete(runId);
        settle(() => reject(new ApiError(502, rustError(stderr) || `serve exited (${signal ?? code})`)));
      });
    });

  const startApply = (runId, folder) =>
    new Promise((resolve, reject) => {
      serving.get(runId)?.kill('SIGTERM');
      pendingApplies.delete(runId);
      let logFd = fs.openSync(path.join(logsDir, 'folder-serve.log'), 'a');
      const closeLogFd = () => {
        if (logFd !== null) {
          try {
            fs.closeSync(logFd);
          } catch {
            // already closed
          }
          logFd = null;
        }
      };
      const child = runBin(
        ['local', 'apply-folder', '--run', runId, '--folder', folder, '--exit-with-parent'],
        { STATECRAFT_LOCAL_SIGNIN_SECRET: signInSecret, STATECRAFT_BACKEND_URL: backendUrl },
        ['pipe', 'pipe', 'pipe'],
      );
      serving.set(runId, child);
      let settled = false;
      let stdoutBuf = '';
      let stderr = '';
      const settle = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        settle(() => reject(new ApiError(504, 'The folder serve did not start in time')));
      }, SERVE_START_TIMEOUT_MS);
      child.stdout.on('data', (c) => {
        if (logFd !== null) fs.writeSync(logFd, c);
        stdoutBuf += String(c);
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line === 'serving') {
            log(`Serving ${folder} (apply mode) to run ${runId}.`);
            settle(resolve);
          } else if (line.startsWith('confirm ')) {
            try {
              const payload = JSON.parse(line.slice('confirm '.length));
              if (Array.isArray(payload?.files)) {
                pendingApplies.set(runId, {
                  runId,
                  label: typeof payload.label === 'string' ? payload.label : 'folder',
                  files: payload.files.filter((f) => typeof f === 'string'),
                  newFiles: Array.isArray(payload.newFiles)
                    ? payload.newFiles.filter((f) => typeof f === 'string')
                    : [],
                  stdin: child.stdin,
                });
              }
            } catch {
              // Malformed confirm frame; leave unanswered so stdin EOF declines.
            }
          }
        }
      });
      child.stderr.on('data', (c) => {
        if (logFd !== null) fs.writeSync(logFd, c);
        stderr += c;
      });
      child.on('error', (e) => {
        closeLogFd();
        if (serving.get(runId) === child) serving.delete(runId);
        pendingApplies.delete(runId);
        settle(() => reject(new ApiError(500, `Could not run ${bin}: ${e.message}`)));
      });
      child.on('exit', (code, signal) => {
        closeLogFd();
        if (serving.get(runId) === child) serving.delete(runId);
        pendingApplies.delete(runId);
        settle(() => reject(new ApiError(502, rustError(stderr) || `serve exited (${signal ?? code})`)));
      });
    });

  const routes = {
    '/local/folders': (body) =>
      listFolders({
        path: body.path,
        showHidden: body.showHidden === true,
        includeManifestFiles: body.includeManifestFiles === true,
      }),
    '/local/folder-check': async (body) => ({ path: await check(body.path) }),
    '/local/sync-folder-check': async (body) => ({ path: await checkSyncFolder(body.path) }),
    '/local/manifest-file-check': async (body) => ({ path: await checkManifestFile(body.path) }),
    '/local/folder-pick-native': async (body) => {
      const mode =
        body.mode === 'manifest-file' || body.mode === 'sync-folder' ? body.mode : 'import-folder';
      const picked = await runNativeOsPicker(mode);
      if (picked.cancelled || !picked.rawPath) return { path: null, cancelled: true };
      const validated =
        mode === 'manifest-file'
          ? await checkManifestFile(picked.rawPath)
          : mode === 'sync-folder'
            ? await checkSyncFolder(picked.rawPath)
            : await check(picked.rawPath);
      return { path: validated, cancelled: false };
    },
    '/local/folder-serve': async (body) => {
      const { runId, runKind } = validRun(body);
      const folder = await check(body.path);
      remembered.set(runId, { folder, kind: runKind });
      await startServe(runId, runKind, folder);
      return { ok: true };
    },
    '/local/folder-serve/resume': async (body) => {
      const { runId, runKind } = validRun(body);
      // The run already holds the folder's path, and the worker reads it from
      // disk, so a restart loses nothing. If the folder has gone, the run
      // fails with a message that names it.
      const known = remembered.get(runId);
      if (known && known.kind === runKind && fs.existsSync(known.folder)) {
        await startServe(runId, runKind, known.folder);
      }
      return { ok: true };
    },
    '/local/folder-source/bind': async (body) => {
      const workspaceId = validId(body.workspaceId, 'workspace');
      const designSystemId = validId(body.designSystemId, 'design system');
      let folder = null;
      if (typeof body.runId === 'string' && RUN_ID.test(body.runId)) {
        const known = remembered.get(body.runId);
        if (known && fs.existsSync(known.folder)) folder = known.folder;
      }
      if (!folder && typeof body.path === 'string' && body.path.trim()) {
        folder = await check(body.path);
      }
      if (!folder) throw new ApiError(409, 'Choose the folder again', 'NEEDS_REPICK');
      const args = [
        'local',
        'bind-folder',
        '--workspace',
        workspaceId,
        '--design-system',
        designSystemId,
        '--folder',
        folder,
      ];
      if (typeof body.manifestPath === 'string' && body.manifestPath.trim()) {
        args.push('--manifest-path', body.manifestPath.trim());
      }
      await runShort(args);
      return { ok: true };
    },
    '/local/folder-source/resolve': async (body) => {
      const designSystemId = validId(body.designSystemId, 'design system');
      return { binding: await resolveSource(designSystemId) };
    },
    '/local/folder-source/serve': async (body) => {
      const designSystemId = validId(body.designSystemId, 'design system');
      const { runId, runKind } = validRun(body);
      const binding = await resolveSource(designSystemId);
      if (!binding) throw new ApiError(409, 'Choose the folder again', 'NEEDS_REPICK');
      await startServe(runId, runKind, binding.root);
      return { ok: true };
    },
    '/local/folder-apply': async (body) => {
      const designSystemId = validId(body.designSystemId, 'design system');
      const runId = validId(body.runId, 'run');
      const binding = await resolveSource(designSystemId);
      if (!binding) throw new ApiError(409, 'Choose the folder again', 'NEEDS_REPICK');
      await startApply(runId, binding.root);
      return { ok: true };
    },
    '/local/folder-apply/pending': async () => {
      const first = pendingApplies.values().next().value;
      return {
        pending: first
          ? { runId: first.runId, label: first.label, files: first.files, newFiles: first.newFiles }
          : null,
      };
    },
    '/local/folder-apply/respond': async (body) => {
      const runId = validId(body.runId, 'run');
      if (typeof body.approved !== 'boolean') throw new ApiError(400, 'Expected approved boolean');
      const entry = pendingApplies.get(runId);
      if (entry) {
        pendingApplies.delete(runId);
        try {
          entry.stdin.write(body.approved ? 'approve\n' : 'decline\n');
        } catch {
          // Process already exited.
        }
      }
      return { ok: true };
    },
    '/local/machine/status': async () => {
      const out = await runShort(['local', 'machine-status']);
      return JSON.parse(out);
    },
    '/local/machine/sync-folder': async (body) => {
      const validated = await checkSyncFolder(body.path);
      const out = await runShort(['local', 'set-sync-folder', '--folder', validated]);
      return JSON.parse(out);
    },
    '/local/machine/sync-now': async () => {
      const out = await runShort(['local', 'sync-now']);
      return JSON.parse(out);
    },
    '/local/machine/project-folders': async () => ({
      folders: JSON.parse(await runShort(['local', 'project-folders'])),
    }),
    '/local/machine/project-folder/read': async (body) => {
      const folder = await check(body.path);
      return JSON.parse(await runShort(['local', 'read-project-folder', '--folder', folder]));
    },
    '/local/machine/project-folder/imported': async (body) => {
      const folder = await check(body.path);
      await runShort(['local', 'project-folder-imported', '--folder', folder]);
      return { ok: true };
    },
    '/local/machine/open-path': async (body) => {
      if (typeof body.path !== 'string' || !body.path.trim()) {
        throw new ApiError(400, 'Expected a path to open');
      }
      const checkedRaw = await runShort(['local', 'check-open-path', '--path', expandHome(body.path)]);
      const checked = JSON.parse(checkedRaw);
      const revealFile = body.reveal === true && !checked.isDir;
      if (process.platform === 'darwin') {
        const openArgs = revealFile ? ['-R', checked.path] : [checked.path];
        spawn('open', openArgs, { stdio: 'ignore', detached: true }).unref();
      } else {
        const dirTarget = checked.isDir ? checked.path : path.dirname(checked.path);
        spawn('xdg-open', [dirTarget], { stdio: 'ignore', detached: true }).unref();
      }
      return { ok: true };
    },
    '/local/machine/resolve-state-file': async (body) => {
      const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
      const stateId = typeof body.stateId === 'string' ? body.stateId.trim() : '';
      if (!projectId || !stateId) return { path: null };
      try {
        const folders = JSON.parse(await runShort(['local', 'project-folders']));
        const match = Array.isArray(folders)
          ? folders.find((f) => f && f.linkedProjectId === projectId && typeof f.path === 'string')
          : null;
        if (!match) return { path: null };
        const projectRoot = fs.realpathSync(match.path);
        const syncStatePath = path.join(projectRoot, '.sync-state.json');
        const parsed = JSON.parse(fs.readFileSync(syncStatePath, 'utf8'));
        const frame = parsed?.frames?.[stateId];
        if (!frame || frame.removed || frame.removing || typeof frame.file !== 'string' || !frame.file) {
          return { path: null };
        }
        if (frame.file.includes('/') || frame.file.includes('\\') || frame.file === '.' || frame.file === '..') {
          return { path: null };
        }
        const candidate = fs.realpathSync(path.join(projectRoot, 'states', frame.file));
        const rel = path.relative(projectRoot, candidate);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.statSync(candidate).isFile()) {
          return { path: null };
        }
        return { path: candidate };
      } catch {
        return { path: null };
      }
    },
    '/local/machine/detect-editors': async () => {
      const specs = [
        { id: 'cursor', label: 'Cursor', bin: 'cursor', macApp: 'Cursor.app' },
        { id: 'vscode', label: 'VS Code', bin: 'code', macApp: 'Visual Studio Code.app' },
        { id: 'zed', label: 'Zed', bin: 'zed', macApp: 'Zed.app' },
        { id: 'windsurf', label: 'Windsurf', bin: 'windsurf', macApp: 'Windsurf.app' },
      ];
      const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
      const isExecutableFile = (full) => {
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) return false;
          if (process.platform === 'win32') return true;
          return (st.mode & 0o111) !== 0;
        } catch {
          return false;
        }
      };
      const hasBin = (bin) => pathDirs.some((dir) => isExecutableFile(path.join(dir, bin)));
      const hasMacApp = (app) =>
        process.platform === 'darwin' &&
        (fs.existsSync(path.join('/Applications', app)) ||
          fs.existsSync(path.join(os.homedir(), 'Applications', app)));
      const editors = specs
        .filter((s) => hasBin(s.bin) || hasMacApp(s.macApp))
        .map(({ id, label }) => ({ id, label }));
      return { editors };
    },
    '/local/machine/open-in-editor': async (body) => {
      if (typeof body.path !== 'string' || !body.path.trim()) {
        throw new ApiError(400, 'Expected a path to open');
      }
      const editor = typeof body.editor === 'string' ? body.editor.trim() : 'default';
      const allowed = {
        cursor: { bin: 'cursor', macApp: 'Cursor' },
        vscode: { bin: 'code', macApp: 'Visual Studio Code' },
        zed: { bin: 'zed', macApp: 'Zed' },
        windsurf: { bin: 'windsurf', macApp: 'Windsurf' },
        default: { bin: null, macApp: null },
      };
      const spec = allowed[editor];
      if (!spec) {
        throw new ApiError(400, `Unsupported editor: ${editor}`);
      }
      const checkedRaw = await runShort(['local', 'check-open-path', '--path', expandHome(body.path)]);
      const checked = JSON.parse(checkedRaw);
      const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
      const findBin = (bin) => {
        if (!bin) return null;
        for (const dir of pathDirs) {
          const full = path.join(dir, bin);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) {
              return full;
            }
          } catch {
            // continue
          }
        }
        return null;
      };
      const spawnDetached = (cmd, args) => {
        const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
        child.on('error', () => {
          // Detached launcher failures must not crash the local API server.
        });
        child.unref();
      };
      const exe = findBin(spec.bin);
      if (exe) {
        spawnDetached(exe, ['--', checked.path]);
        return { ok: true };
      }
      if (process.platform === 'darwin') {
        const args = spec.macApp ? ['-a', spec.macApp, '--', checked.path] : ['--', checked.path];
        spawnDetached('/usr/bin/open', args);
        return { ok: true };
      }
      if (editor === 'default') {
        spawnDetached('xdg-open', [checked.path]);
        return { ok: true };
      }
      throw new ApiError(400, `${editor} is not installed on PATH`);
    },
    '/local/machine/live-list': async () => {
      const out = await runShort(['local', 'live-list']);
      return { rows: out ? JSON.parse(out) : [] };
    },
    '/local/machine/live-register': async (body) => {
      const workspaceId = validId(body.workspaceId, 'workspace');
      const slug = validLiveSlug(body.slug);
      if (typeof body.repoRoot !== 'string' || !path.isAbsolute(expandHome(body.repoRoot))) {
        throw new ApiError(400, 'Expected an absolute repoRoot path');
      }
      if (typeof body.manifestPath !== 'string' || !body.manifestPath.trim()) {
        throw new ApiError(400, 'Expected a manifestPath');
      }
      const out = await runShort(
        [
          'local',
          'live-register',
          '--workspace',
          workspaceId,
          '--slug',
          slug,
          '--repo-root',
          expandHome(body.repoRoot),
          '--manifest-path',
          body.manifestPath.trim(),
        ],
        { STATECRAFT_LOCAL_SIGNIN_SECRET: signInSecret, STATECRAFT_BACKEND_URL: backendUrl },
      );
      return JSON.parse(out);
    },
    // The `slug:` a statecraft.yaml declares, to fill the connect dialog's
    // name field. `null` when it declares none, and the user types a name.
    '/local/machine/manifest-slug': async (body) => {
      const manifest = await checkManifestFile(body.manifestPath);
      const out = await runShort(['local', 'manifest-slug', '--manifest', manifest]);
      const { slug } = JSON.parse(out);
      return { slug: typeof slug === 'string' && slug ? slug : null };
    },
    '/local/machine/live-build': async (body) => {
      const workspaceId = validId(body.workspaceId, 'workspace');
      const slug = validLiveSlug(body.slug);
      const out = await runShort([
        'local',
        'live-build',
        '--workspace',
        workspaceId,
        '--slug',
        slug,
      ]);
      return JSON.parse(out);
    },
    '/local/machine/live-unregister': async (body) => {
      const workspaceId = validId(body.workspaceId, 'workspace');
      const slug = validLiveSlug(body.slug);
      const out = await runShort(['local', 'live-unregister', '--workspace', workspaceId, '--slug', slug]);
      return JSON.parse(out);
    },
    // Run a command a build offered, after the user clicked its button. The
    // Rust side rebuilds the command from statecraft.yaml and package.json
    // and refuses anything else, so the text sent here only selects one of
    // those. The folder goes through the same check as a folder import.
    //
    // A folder import that is not registered yet sends `importRunId` and
    // `repoRoot` in place of `workspaceId` and `slug`. The command is then
    // checked against the manifest the import built with, which the worker
    // keeps in its build cache.
    '/local/machine/setup-command/start': async (body) => {
      let target;
      if (body.importRunId !== undefined) {
        const importRunId = validId(body.importRunId, 'run');
        if (!cacheDir) throw new ApiError(400, 'This stack has no build cache');
        const repoRoot = await check(body.repoRoot);
        const manifest = path.join(cacheDir, 'ds-build', importRunId, IMPORT_SETUP_MANIFEST);
        target = ['--manifest', manifest, '--repo-root', repoRoot];
      } else {
        const workspaceId = validId(body.workspaceId, 'workspace');
        const slug = validLiveSlug(body.slug);
        target = ['--workspace', workspaceId, '--slug', slug];
      }
      const command = validSetupCommand(body.command);
      const cwd = await check(body.cwd);
      // Two installs in one folder at once can corrupt node_modules.
      for (const other of setupRuns.values()) {
        if (other.cwd === cwd && other.snapshot.state === 'running') {
          throw new ApiError(409, `A command is already running in ${cwd}. Wait for it to finish, then run \`${command}\`.`);
        }
      }
      const runId = randomBytes(16).toString('hex');
      const record = {
        snapshot: { runId, state: 'running', output: [], error: null },
        child: null,
        cwd,
        stopping: null,
      };
      setupRuns.set(runId, record);
      // Map order is start order. Remove the oldest finished runs over the limit.
      const finished = [...setupRuns].filter(([, r]) => r.snapshot.state !== 'running');
      for (const [id] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_SETUP_RUNS))) {
        setupRuns.delete(id);
      }
      // A process group of its own, so Cancel can stop the command and
      // everything it started. The command shares the group.
      const child = runBin(
        ['local', 'run-setup-command', ...target, '--command', command, '--cwd', cwd],
        {},
        ['ignore', 'pipe', 'pipe'],
        { detached: true },
      );
      record.child = child;
      log(`Running \`${command}\` in ${cwd}.`);
      let buf = '';
      let stderr = '';
      let result = null;
      const push = (line) => {
        const output = record.snapshot.output;
        output.push(line);
        if (output.length > MAX_SETUP_OUTPUT_LINES) output.splice(0, output.length - MAX_SETUP_OUTPUT_LINES);
      };
      child.stdout.on('data', (c) => {
        buf += String(c);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.startsWith('out ')) push(line.slice('out '.length));
          else if (line === 'done ok' || line === 'done failed') result = line;
        }
      });
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', (e) => {
        record.child = null;
        record.snapshot = { ...record.snapshot, state: 'failed', error: `Could not run ${bin}: ${e.message}` };
      });
      child.on('exit', (code) => {
        // `record.child` stays set while a cancel is stopping the group.
        if (record.stopping) return;
        record.child = null;
        const ok = code === 0 && result === 'done ok';
        record.snapshot = {
          ...record.snapshot,
          state: ok ? 'succeeded' : 'failed',
          error: ok || result === 'done failed' ? null : rustError(stderr),
        };
      });
      return record.snapshot;
    },
    // The command running in a folder, so a page loaded while it runs shows
    // Running and Cancel in place of Run. `null` when none runs there, or
    // when the folder does not pass the folder check.
    '/local/machine/setup-command/current': async (body) => {
      let cwd;
      try {
        cwd = await check(body.cwd);
      } catch {
        return { run: null };
      }
      for (const record of setupRuns.values()) {
        if (record.cwd === cwd && record.snapshot.state === 'running') return { run: record.snapshot };
      }
      return { run: null };
    },
    '/local/machine/setup-command/status': async (body) => {
      if (typeof body.runId !== 'string' || !SETUP_RUN_ID.test(body.runId)) {
        throw new ApiError(400, 'Unknown run');
      }
      return { run: setupRuns.get(body.runId)?.snapshot ?? null };
    },
    // Stop a running setup command: SIGTERM to its whole process group, then
    // SIGKILL after a short wait. Answers once the group has gone. A run that
    // has already finished is returned as it is.
    '/local/machine/setup-command/cancel': async (body) => {
      if (typeof body.runId !== 'string' || !SETUP_RUN_ID.test(body.runId)) {
        throw new ApiError(400, 'Unknown run');
      }
      const record = setupRuns.get(body.runId);
      if (!record) return { run: null };
      if (record.snapshot.state !== 'running') return { run: record.snapshot };
      log(`Cancelling the command in ${record.cwd}.`);
      await stopSetupRun(record);
      record.child = null;
      if (record.snapshot.state === 'running') {
        record.snapshot = { ...record.snapshot, state: 'cancelled', error: null };
      }
      return { run: record.snapshot };
    },
    '/local/machine/mcp-status': async () => {
      const out = await runShort(['mcp', 'status', '--json']);
      return JSON.parse(out);
    },
    '/local/machine/mcp-install': async (body) => {
      const args = ['mcp', 'install', '--json'];
      if (typeof body.client === 'string' && body.client.trim()) {
        const client = body.client.trim();
        if (!/^[a-z0-9-]+$/.test(client)) {
          throw new ApiError(400, 'Invalid MCP client id');
        }
        args.push('--client', client);
      }
      const out = await runShort(args);
      return JSON.parse(out);
    },
    '/local/machine/change-request-cli': async (body) => {
      const host = typeof body.host === 'string' ? body.host.trim() : '';
      if (host !== 'github' && host !== 'gitlab') {
        throw new ApiError(400, 'Expected host github or gitlab');
      }
      const out = await runShort(['local', 'change-request-cli', '--host', host]);
      return JSON.parse(out);
    },
    '/local/machine/agent-import/start': async (body) => {
      const client = typeof body.client === 'string' ? body.client.trim() : '';
      if (!/^(claude-code|codex|cursor|claude-desktop)$/.test(client)) {
        throw new ApiError(400, 'Unsupported coding agent');
      }
      const task = body.task && typeof body.task === 'object' ? body.task : null;
      const taskKind = typeof task?.kind === 'string' ? task.kind : 'design_system_import';
      const rawFolder = typeof body.folder === 'string' ? body.folder.trim() : '';
      let folder = null;
      if (rawFolder) {
        folder = await check(rawFolder);
      } else if (taskKind === 'design_system_import' && typeof task?.repoUrl === 'string') {
        // The run clones the repository first and shows its progress. This
        // editor runs on one machine, so git may use the user's own SSH setup.
        const address = parseRepoAddress(task.repoUrl, { ...gitHostOptions(env ?? process.env), allowSsh: true });
        if (!address.ok) throw new ApiError(400, address.message);
      } else if (taskKind !== 'editor_chat' && taskKind !== 'handoff_plan' && !WORKER_TASK_KINDS.has(taskKind)) {
        throw new ApiError(400, 'Choose a repository folder first');
      }
      const runId = `agent${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 10)}`;
      const args = ['local', 'run-agent', '--run-id', runId, '--client', client];
      if (folder) {
        args.push('--folder', folder);
      }
      if (typeof body.workspaceRef === 'string' && body.workspaceRef.trim()) {
        args.push('--workspace', body.workspaceRef.trim());
      }
      if (task) {
        args.push('--task-json', JSON.stringify(task));
      }
      return await new Promise((resolve, reject) => {
        const logFd = fs.openSync(path.join(logsDir, 'agent-import.log'), 'a');
        // A new process group, which the coding agent and its children join,
        // so Cancel can stop all of them (`stopAgentRun`).
        // Standard input carries the answer to a code handoff's approval
        // screen (`/local/machine/agent-import/respond`). If it closes,
        // `run-agent` declines the changes.
        const child = runBin(args, {}, ['pipe', 'pipe', 'pipe'], { detached: true });
        child.stdin.on('error', () => {
          // `run-agent` has exited; there is nothing left to answer.
        });
        // `child` is cleared when `run-agent` exits. `proc` is kept, since the
        // agent it started may still be running in the group.
        const record = {
          snapshot: null,
          child,
          proc: child,
          stopping: null,
          pendingDiffs: new Map(),
        };
        agentRuns.set(runId, record);

        let settled = false;
        const stdoutDecoder = new StringDecoder('utf8');
        let stdoutBuf = '';
        let stderr = '';
        const settle = (fn) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        const timer = setTimeout(() => {
          void stopAgentRun(record);
          settle(() => reject(new ApiError(504, 'Coding agent did not start in time')));
        }, 15000);

        const handleStdoutLine = (line) => {
          if (line.startsWith('diff ')) {
            // Never log `diff ` lines to `agent-import.log` (prevents source leakage).
            const rest = line.slice('diff '.length);
            const sp = rest.indexOf(' ');
            if (sp > 0) {
              const reqId = rest.slice(0, sp);
              const pending = record.pendingDiffs.get(reqId);
              if (pending) {
                record.pendingDiffs.delete(reqId);
                clearTimeout(pending.timer);
                try {
                  const payload = JSON.parse(rest.slice(sp + 1));
                  if (payload?.ok && payload.diff) {
                    pending.resolve(payload.diff);
                  } else {
                    pending.reject(new ApiError(400, payload?.error || 'Could not load diff'));
                  }
                } catch {
                  pending.reject(new ApiError(500, 'Malformed diff response'));
                }
              }
            }
            return;
          }
          fs.writeSync(logFd, `${line}\n`);
          if (line.startsWith('snapshot ')) {
            try {
              const snap = JSON.parse(line.slice('snapshot '.length));
              // While stopping, keep final activities ("Did not finish: …",
              // discarded copy notes) emitted during shutdown without
              // reporting `cancelled` before the process group has exited.
              if (record.stopping && settled) {
                record.snapshot = snap.state === 'cancelled' ? { ...snap, state: 'running' } : snap;
                return;
              }
              record.snapshot = snap;
              settle(() => resolve(snap));
            } catch {
              // Ignore malformed partial frame
            }
          }
        };

        child.stdout.on('data', (c) => {
          stdoutBuf += stdoutDecoder.write(c);
          const lines = stdoutBuf.split('\n');
          stdoutBuf = lines.pop() ?? '';
          for (const line of lines) {
            handleStdoutLine(line);
          }
        });
        child.stderr.on('data', (c) => {
          fs.writeSync(logFd, c);
          stderr += String(c);
        });
        child.on('error', (e) => {
          settle(() => reject(new ApiError(500, `Could not run ${bin}: ${e.message}`)));
        });
        child.on('exit', (code, signal) => {
          const tail = stdoutBuf + stdoutDecoder.end();
          if (tail.trim()) handleStdoutLine(tail);
          fs.closeSync(logFd);
          record.child = null;
          for (const pending of record.pendingDiffs.values()) {
            clearTimeout(pending.timer);
            pending.reject(new ApiError(409, 'This run has ended'));
          }
          record.pendingDiffs.clear();
          if (!settled) {
            agentRuns.delete(runId);
            settle(() =>
              reject(new ApiError(400, rustError(stderr) || `Agent exited (${signal ?? code})`)),
            );
          } else if (!record.stopping && record.snapshot && record.snapshot.state === 'running') {
            // `run-agent` exits with 143 when it stops on SIGTERM.
            const stopped = signal === 'SIGTERM' || code === 143;
            record.snapshot = {
              ...record.snapshot,
              state: stopped ? 'cancelled' : 'failed',
              headline: stopped ? 'Cancelled.' : 'Agent exited unexpectedly.',
              error: stopped ? undefined : rustError(stderr),
              updatedAtMs: Date.now(),
            };
          }
        });
      });
    },
    '/local/machine/agent-import/status': async (body) => {
      const runId = validId(body.runId, 'run');
      return { run: agentRuns.get(runId)?.snapshot ?? null };
    },
    '/local/machine/agent-import/diff': async (body) => {
      const runId = validId(body.runId, 'run');
      const rel = typeof body.rel === 'string' ? body.rel : '';
      if (!rel || rel.length > 1024) {
        throw new ApiError(400, 'Expected a relative file path');
      }
      const record = agentRuns.get(runId);
      if (!record?.child || !record.snapshot?.writeBack) {
        throw new ApiError(409, 'This run is not waiting for approval');
      }
      const reqId = randomBytes(8).toString('hex');
      const diff = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          record.pendingDiffs.delete(reqId);
          reject(new ApiError(504, 'Diff request timed out'));
        }, 5000);
        record.pendingDiffs.set(reqId, { resolve, reject, timer });
        try {
          record.child.stdin.write(`diff ${reqId} ${JSON.stringify(rel)}\n`);
        } catch {
          clearTimeout(timer);
          record.pendingDiffs.delete(reqId);
          reject(new ApiError(409, 'This run has ended'));
        }
      });
      return { diff };
    },
    '/local/machine/agent-import/respond': async (body) => {
      const runId = validId(body.runId, 'run');
      const decision = body.decision;
      if (decision !== 'approve' && decision !== 'approve-overwrite' && decision !== 'decline') {
        throw new ApiError(400, 'Expected decision approve, approve-overwrite or decline');
      }
      const record = agentRuns.get(runId);
      // Only a run that is showing its changes can be answered.
      if (!record?.child || !record.snapshot?.writeBack) {
        throw new ApiError(409, 'This run is not waiting for approval');
      }
      try {
        record.child.stdin.write(`${decision}\n`);
      } catch {
        throw new ApiError(409, 'This run has ended');
      }
      return { ok: true };
    },
    '/local/machine/agent-import/cancel': async (body) => {
      const runId = validId(body.runId, 'run');
      const record = agentRuns.get(runId);
      if (!record) return { run: null };
      // The run reads as cancelled only once its whole process group is gone.
      if (record.child || record.stopping || record.snapshot?.state === 'running') {
        await stopAgentRun(record);
      }
      if (
        record.snapshot &&
        (record.snapshot.state === 'running' || record.snapshot.state === 'launched_external')
      ) {
        record.snapshot = {
          ...record.snapshot,
          state: 'cancelled',
          headline: 'Cancelled.',
          detail: undefined,
          updatedAtMs: Date.now(),
        };
      }
      return { run: record.snapshot };
    },
  };

  const handler = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const route = routes[url.pathname];
    if (!url.pathname.startsWith('/local/')) return false;
    if (!route) {
      send(res, 404, { error: 'Not found' });
      return true;
    }
    if (req.method !== 'POST') {
      send(res, 405, { error: 'Use POST' });
      return true;
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (req.headers.origin !== editorOrigin || (fetchSite && fetchSite !== 'same-origin')) {
      send(res, 403, { error: 'Only the Statecraft editor can use this' });
      return true;
    }
    if (!secretMatches(req.headers.authorization, signInSecret)) {
      send(res, 401, { error: 'Not signed in' });
      return true;
    }
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      send(res, 415, { error: 'Send JSON' });
      return true;
    }
    readJson(req)
      .then((body) => route(body && typeof body === 'object' ? body : {}))
      .then((result) => send(res, 200, result))
      .catch((err) => {
        const status = err instanceof ApiError ? err.status : 500;
        send(res, status, { error: err?.message ?? String(err), ...(err?.code ? { code: err.code } : {}) });
      });
    return true;
  };

  const close = async () => {
    pendingApplies.clear();
    // Setup commands are in process groups of their own too.
    const setupRunning = [...setupRuns.values()].filter((rec) => rec.child);
    setupRuns.clear();
    await Promise.all(setupRunning.map(stopSetupRun));
    for (const child of serving.values()) child.kill('SIGTERM');
    serving.clear();
    // Agent runs are in process groups of their own, so stopping the stack
    // does not reach them. Stop each group and wait for it.
    const running = [...agentRuns.values()].filter((rec) => rec.child || rec.stopping);
    agentRuns.clear();
    await Promise.all(running.map(stopAgentRun));
  };

  return { handler, close };
}

function validId(id, label) {
  if (typeof id !== 'string' || !RUN_ID.test(id)) throw new ApiError(400, `Unknown ${label}`);
  return id;
}

function validLiveSlug(slug) {
  if (typeof slug !== 'string' || !LIVE_SLUG_RE.test(slug)) {
    throw new ApiError(400, 'Invalid design-system slug (3–32 lowercase letters, digits or dashes)');
  }
  return slug;
}

// The command the user clicked. Only its shape is checked here: one line, a
// sane length. Whether it may run is decided in Rust, which rebuilds the
// allowed commands from the repo's declared fields.
function validSetupCommand(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 1000 || /[\r\n\0]/.test(command)) {
    throw new ApiError(400, 'Expected the command to run');
  }
  return command;
}

function validRun(body) {
  const runId = validId(body.runId, 'run');
  if (!RUN_KINDS.has(body.runKind)) throw new ApiError(400, 'Unknown run kind');
  return { runId, runKind: body.runKind };
}
