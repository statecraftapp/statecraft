#!/usr/bin/env node
// End-to-end smoke test for the unsigned Windows release artifacts:
//   1. Silent NSIS install (`Statecraft-windows-x86_64-setup.exe /S`)
//   2. Verify installed layout (`statecraft-tray.exe`, `statecraft.exe`, `local/`, `node/node.exe`)
//   3. Verify `statecraft.exe --version` and bundled `node.exe --version`
//   4. Boot the installed local stack with the bundled Node, wait for `ready {...}`,
//      HTTP-fetch `editorUrl`, and tear down the process tree
//   5. Extract and verify `statecraft-windows-x86_64.zip`
//   6. Silent NSIS uninstall (`uninstall.exe /S`) and verify cleanup
//
// Intended to run on `windows-latest` in `.github/workflows/release.yml`.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.platform !== 'win32') {
  console.error('smoke-test-windows.mjs must run on Windows.');
  process.exit(1);
}

const repoRoot = process.cwd();
const installer = path.join(repoRoot, 'release-assets', 'Statecraft-windows-x86_64-setup.exe');
const cliZip = path.join(repoRoot, 'release-assets', 'statecraft-windows-x86_64.zip');
const expectedVersion = process.env.VERSION || '';
const localAppData = process.env.LOCALAPPDATA;
if (!localAppData) throw new Error('LOCALAPPDATA is not set');
const installDir = path.join(localAppData, 'Statecraft');

function step(label) {
  console.log(`\n▸ ${label}`);
}

function assertFile(p) {
  if (!fs.existsSync(p)) {
    throw new Error(`Expected file missing: ${p}`);
  }
}

async function waitFor(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // Already exited.
  }
}

async function run() {
  assertFile(installer);
  assertFile(cliZip);

  // 1. Silent NSIS install
  step(`Installing ${path.basename(installer)} silently into ${installDir}`);
  execFileSync(installer, ['/S'], { stdio: 'inherit' });

  // 2. Verify installed resource layout
  step('Verifying installed files');
  const appExe = path.join(installDir, 'statecraft-tray.exe');
  const cliExe = path.join(installDir, 'statecraft.exe');
  const bundledNode = path.join(installDir, 'node', 'node.exe');
  const stackEntry = path.join(installDir, 'local', 'stack.mjs');
  const stackManifest = path.join(installDir, 'local', 'manifest.json');
  const uninstaller = path.join(installDir, 'uninstall.exe');
  for (const f of [appExe, cliExe, bundledNode, stackEntry, stackManifest, uninstaller]) {
    assertFile(f);
  }

  // 3. Verify CLI and bundled Node binaries execute cleanly
  step('Checking installed statecraft.exe and bundled node.exe');
  const cliVer = execFileSync(cliExe, ['--version'], { encoding: 'utf8' }).trim();
  console.log(`  statecraft.exe --version -> ${cliVer}`);
  if (expectedVersion && !cliVer.includes(expectedVersion)) {
    throw new Error(`Expected CLI version to contain ${expectedVersion}, got: ${cliVer}`);
  }
  const nodeVer = execFileSync(bundledNode, ['--version'], { encoding: 'utf8' }).trim();
  console.log(`  bundled node.exe --version -> ${nodeVer}`);
  if (!/^v\d+\.\d+\.\d+/.test(nodeVer)) {
    throw new Error(`Unexpected bundled node version: ${nodeVer}`);
  }

  // 4. Boot the installed local stack with the bundled Node runtime
  step('Booting installed local stack and probing editorUrl');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-win-smoke-data-'));
  let stackChild = null;
  try {
    stackChild = spawn(bundledNode, [stackEntry, '--data-dir', dataDir], {
      cwd: installDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stderrChunks = [];
    stackChild.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrChunks.push(text);
      process.stderr.write(`  [stack] ${text}`);
    });

    const ready = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for local stack ready line.\nStderr:\n${stderrChunks.join('')}`));
      }, 90_000);

      stackChild.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (const line of buf.split(/\r?\n/)) {
          if (line.startsWith('ready ')) {
            clearTimeout(timer);
            try {
              resolve(JSON.parse(line.slice('ready '.length)));
            } catch (err) {
              reject(new Error(`Failed to parse ready JSON: ${line} (${err})`));
            }
            return;
          }
        }
      });

      stackChild.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Local stack exited before ready (code=${code}, signal=${signal}).\nStderr:\n${stderrChunks.join('')}`,
          ),
        );
      });
    });

    console.log(`  ready -> editor=${ready.editorUrl} backend=${ready.backendUrl}`);
    if (!ready.editorUrl || !ready.backendUrl) {
      throw new Error(`Incomplete ready payload: ${JSON.stringify(ready)}`);
    }

    // Chromium/WebView2 resolves `*.localhost` internally per RFC 6761, whereas
    // Windows's OS DNS resolver (used by Node's fetch) does not. Connect via
    // 127.0.0.1 while preserving the original Host header.
    const editorParsed = new URL(ready.editorUrl);
    const probeUrl = new URL(ready.editorUrl);
    if (probeUrl.hostname.endsWith('.localhost')) {
      probeUrl.hostname = '127.0.0.1';
    }
    const res = await fetch(probeUrl, { headers: { Host: editorParsed.host } });
    if (!res.ok) {
      throw new Error(`GET ${probeUrl} (Host: ${editorParsed.host}) failed with HTTP ${res.status}`);
    }
    const html = await res.text();
    if (!html.toLowerCase().includes('<html') && !html.toLowerCase().includes('<!doctype html')) {
      throw new Error(`GET ${probeUrl} did not return HTML`);
    }
    console.log(`  GET ${probeUrl} (Host: ${editorParsed.host}) -> HTTP ${res.status} (${html.length} bytes)`);
  } finally {
    if (stackChild && stackChild.pid) {
      killTree(stackChild.pid);
    }
    // Give Windows a moment to release file handles before removing temp dataDir.
    await new Promise((r) => setTimeout(r, 1000));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // 5. Extract and verify standalone CLI zip
  step(`Verifying ${path.basename(cliZip)}`);
  const zipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-win-smoke-zip-'));
  try {
    const winTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(winTar, ['-xf', cliZip, '-C', zipDir], { stdio: 'inherit' });
    const zipCli = path.join(zipDir, 'statecraft.exe');
    assertFile(zipCli);
    assertFile(path.join(zipDir, 'local', 'stack.mjs'));
    assertFile(path.join(zipDir, 'local', 'manifest.json'));
    const zipVer = execFileSync(zipCli, ['--version'], { encoding: 'utf8' }).trim();
    console.log(`  zip statecraft.exe --version -> ${zipVer}`);
    if (expectedVersion && !zipVer.includes(expectedVersion)) {
      throw new Error(`Expected zip CLI version to contain ${expectedVersion}, got: ${zipVer}`);
    }
  } finally {
    fs.rmSync(zipDir, { recursive: true, force: true });
  }

  // 6. Silent NSIS uninstall
  step(`Uninstalling silently via ${uninstaller}`);
  execFileSync(uninstaller, ['/S'], { stdio: 'inherit' });
  // NSIS uninstaller spawns a copy of itself in %TEMP% so it can delete itself;
  // wait until statecraft-tray.exe is gone.
  const removed = await waitFor(() => !fs.existsSync(appExe), 30_000, 300);
  if (!removed) {
    throw new Error(`Uninstaller finished but ${appExe} still exists`);
  }
  console.log('  Clean uninstall verified.');
  console.log('\n✓ Windows release smoke test passed.');
}

run().catch((err) => {
  console.error(`\n✗ Windows release smoke test failed:\n${err instanceof Error ? err.stack || err.message : err}`);
  process.exit(1);
});
