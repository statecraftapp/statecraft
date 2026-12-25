// Checks that run a design system's own code, or read what a build wrote.
//
// Each one runs in a child process, through the build host. On a team server
// that is the build account. In Local mode it is the user's own account, with
// the allow-listed environment in `childEnv.ts`.

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runBuild } from '../buildHost/index.js';
import type { DsComponentRenderRunResult, RenderRunResult, StateToRender } from '../renderHarness.js';
import type { FreeIdentifierScan } from '../dsImport/freeIdentifiers.js';
import type { ParsedDs } from '../yamlScope.js';

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url));
const PREBUNDLED_CHILD = fileURLToPath(new URL('../../dist/buildTasks-child.mjs', import.meta.url));
const TSX = import.meta.resolve('tsx');
const WORKER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const TIMEOUT_MS = 5 * 60 * 1000;

function childArgs(): string[] {
  if (
    existsSync(PREBUNDLED_CHILD) &&
    (!existsSync(CHILD) ||
      process.env.STATECRAFT_PREBUNDLED_TASKS === '1' ||
      process.env.NODE_ENV === 'production')
  ) {
    return [PREBUNDLED_CHILD];
  }
  return ['--import', TSX, CHILD];
}

export interface CheckBundleRequest {
  bundleJsPath: string;
  framework: 'react' | 'vue';
  defineKeys: string[];
  components: { name: string; snippet: string }[];
}

export interface CheckBundleResult {
  scan?: FreeIdentifierScan;
  scanError?: string;
  /** Absent when there was nothing to render, or no bundle. */
  render?: DsComponentRenderRunResult;
  renderError?: string;
}

/** The parts of a design system the render check reads. */
export type RenderableDs = Pick<ParsedDs, 'framework' | 'bundleJsUrl'>;

export type Task =
  | { kind: 'checkBundle'; args: CheckBundleRequest }
  | { kind: 'renderStates'; args: { parsedDs: RenderableDs; states: StateToRender[] } }
  | { kind: 'readBuildLogs'; args: { dirs: string[] } };

async function runTask<T>(task: Task, signal?: AbortSignal): Promise<T> {
  // Marks the result on stdout, where the design system can also write.
  const marker = `statecraft-result-${randomUUID()} `;
  const out = await runBuild({
    bin: process.execPath,
    args: childArgs(),
    cwd: WORKER_DIR,
    env: { NODE_ENV: process.env.NODE_ENV ?? 'development' },
    timeoutMs: TIMEOUT_MS,
    signal,
    input: JSON.stringify({ marker, task }),
  });
  if (out.kind === 'spawn_failed') throw new Error(`The check did not start: ${out.message}`);
  if (out.kind === 'cancelled') throw new Error('The check was cancelled.');
  if (out.kind === 'timeout') throw new Error(`The check took more than ${TIMEOUT_MS / 60_000} minutes.`);
  const at = out.stdout.lastIndexOf(marker);
  if (at === -1) {
    throw new Error(`The check stopped with code ${out.exitCode}. ${out.stderr.trim().slice(-800)}`);
  }
  const line = out.stdout.slice(at + marker.length).split('\n', 1)[0];
  const result = JSON.parse(line) as { ok: true; value: T } | { ok: false; error: string };
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** Scan a built bundle for undefined names and render each component in it. */
export function checkBundle(args: CheckBundleRequest, signal?: AbortSignal): Promise<CheckBundleResult> {
  return runTask({ kind: 'checkBundle', args }, signal);
}

/** Render each state against the design system's published bundle. */
export async function renderStates(args: {
  parsedDs: RenderableDs;
  states: StateToRender[];
}): Promise<RenderRunResult> {
  if (args.states.length === 0) return { results: [], ok: true };
  const { framework, bundleJsUrl } = args.parsedDs;
  return runTask({ kind: 'renderStates', args: { parsedDs: { framework, bundleJsUrl }, states: args.states } });
}

/** The end of each log the CLI wrote in `dirs`, or an empty string. */
export function readBuildLogs(dirs: string[]): Promise<string> {
  return runTask<string>({ kind: 'readBuildLogs', args: { dirs } }).catch(() => '');
}
