// Preview build (issue #164, decision 1), the second consumer of the export
// agent's output.
//
// The export agent runs to a passing `verify` and then stops, without calling
// `open_pr`. This module takes the verified working tree still sitting in the
// clone and builds it into a design-system bundle, so a designer can view
// every project in the workspace against their pending component edits.
//
// This is the same tree the pull request would carry: the preview is the
// change, compiled, after the repo's own toolchain passed on it. A change
// that cannot be written cleanly never reaches here, since the agent fails at
// `verify` and no preview is produced.
//
// The mechanism is the same one dsImport uses (`processPublishRun.ts`):
// spawn the real `statecraft publish` binary inside the clone rather than a
// bespoke bundler, so preview bundles and published bundles are built by
// identical code.

import { spawn } from 'node:child_process';
import { buildChildEnv } from '../childEnv.js';
import path from 'node:path';
import { log } from '../log.js';
import { STATECRAFT_CLONE_FLAG } from '../dsImport/bundlerRunner.js';
import { isWorkerCopy } from '../workerCopies.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';
// A preview build is install + bundle. Measured ~13s cold / ~5s warm on a
// 25-component styled-components DS; this cap is for a pathological repo.
const PUBLISH_TIMEOUT_MS = 10 * 60 * 1000;

export type PreviewBuildResult =
  | { ok: true; designSystemId: string; jsHash: string; durationMs: number }
  | { ok: false; phase: string; message: string };

/**
 * The `statecraft publish` arguments for a preview build. Verify has already
 * installed in the worker's copy with `--ignore-scripts` and left no install
 * record, so `--statecraft-clone` makes publish install again with the
 * packages' lifecycle scripts. Never passed for a folder that is not a copy
 * the worker made.
 */
export function previewPublishArgs(manifestPath: string, slug: string, workerCopy: boolean): string[] {
  return [
    'publish',
    '--slug',
    slug,
    '--manifest',
    manifestPath,
    '--non-interactive',
    ...(workerCopy ? [STATECRAFT_CLONE_FLAG] : []),
  ];
}

export async function buildPreviewFromVerifiedTree(opts: {
  runId: string;
  repoRoot: string;
  /** Manifest path relative to the repo root — usually `statecraft.yaml`. */
  manifestRelPath: string;
  slug: string;
  token: string;
}): Promise<PreviewBuildResult> {
  const manifestPath = path.join(opts.repoRoot, opts.manifestRelPath);
  const args = previewPublishArgs(manifestPath, opts.slug, await isWorkerCopy(opts.repoRoot));

  log.info('preview-build: invoking statecraft publish on the verified tree', {
    runId: opts.runId,
    bin: BIN,
    slug: opts.slug,
    repoRoot: opts.repoRoot,
  });

  const result = await spawnAndCollect(BIN, args, opts.repoRoot, opts.token);

  if (result.kind === 'timeout') {
    return {
      ok: false,
      phase: 'preview_build_timeout',
      message: `The preview build exceeded ${PUBLISH_TIMEOUT_MS / 1000}s. Last output:\n\n${tail(result.stderr)}`,
    };
  }
  if (result.kind === 'spawn_failed') {
    return {
      ok: false,
      phase: 'preview_build_binary_missing',
      message: `Failed to spawn ${BIN}: ${result.message}`,
    };
  }

  const payload = pickLastJsonLine(result.stdout);
  if (!payload) {
    return {
      ok: false,
      phase: 'preview_build_no_status',
      message:
        `\`statecraft publish\` exited ${result.exitCode} without a JSON status line. ` +
        `Last output:\n\n${tail(result.stderr)}`,
    };
  }

  const status = String(payload.status ?? '');
  if (status !== 'published' && status !== 'nochange') {
    // The verified tree failed to build. This is a distinct outcome from a
    // failed verify: `verify` runs install + typecheck + lint and does not
    // run the build by default (verifyRunner.ts), so a tree can pass every
    // check the agent saw and still fail to compile. It is surfaced on its
    // own phase so the designer is told which stage broke.
    // The CLI reports build failures as structured JSON rather than on
    // stderr, so the payload is the only place the cause lives.
    const detail =
      [payload.error, payload.message, payload.hint, payload.phase]
        .filter((v) => typeof v === 'string' && v)
        .join('\n') || JSON.stringify(payload);
    return {
      ok: false,
      phase: 'preview_build_failed',
      message:
        `The change passed the repo's checks but the design-system bundle failed to build ` +
        `(status: ${status || 'unknown'}).\n\n${detail}\n\n${tail(result.stderr)}`,
    };
  }

  return {
    ok: true,
    designSystemId: String(payload.designSystemId ?? ''),
    jsHash: String(payload.jsHash ?? ''),
    durationMs: Number(payload.durationMs ?? 0),
  };
}

type SpawnResult =
  | { kind: 'ok'; exitCode: number; stdout: string; stderr: string }
  | { kind: 'timeout'; stdout: string; stderr: string }
  | { kind: 'spawn_failed'; message: string };

function spawnAndCollect(bin: string, args: string[], cwd: string, token: string): Promise<SpawnResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(bin, args, {
      cwd,
      // The build runs the repository's own code; see childEnv.ts.
      env: buildChildEnv({
        STATECRAFT_TOKEN: token,
        STATECRAFT_NON_INTERACTIVE: '1',
        VITE_CONVEX_URL: process.env.VITE_CONVEX_URL ?? process.env.CONVEX_URL ?? '',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ kind: 'timeout', stdout, stderr });
    }, PUBLISH_TIMEOUT_MS);

    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ kind: 'spawn_failed', message: String(err) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ kind: 'ok', exitCode: code ?? -1, stdout, stderr });
    });
  });
}

function pickLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      /* keep scanning upward */
    }
  }
  return null;
}

function tail(s: string, n = 40): string {
  return s.split('\n').slice(-n).join('\n');
}
