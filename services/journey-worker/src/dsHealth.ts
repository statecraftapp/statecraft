// The design-system health check, run by the worker on a team server.
//
// Every 30 minutes the worker validates each design system's YAML again and
// writes the status when the verdict changes. This catches a package yank or a
// CDN outage. It uses the same validator bundle as the desktop daemon, which
// runs this check itself in Local mode. See `convex/designSystemHealth.ts`.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ConvexHttpClient } from '../../../server/runtime/browserClient.js';
import type { FunctionReturnType } from '../../../server/runtime/server.js';
import { api } from '../../../convex/_generated/api.js';
import { buildChildEnv } from './childEnv.js';
import { pickLastJsonLine } from './dsImport/processPublishRun.js';
import { describeError } from './errors.js';
import { log } from './log.js';

export const HEALTH_INTERVAL_MS = 30 * 60 * 1000;
const VALIDATOR_TIMEOUT_MS = 60 * 1000;
const PAGE_SIZE = 20;

// Both files are listed in `bundle-files.json`, so these paths hold in the
// repo and in the worker bundle.
const VALIDATOR_BUNDLE = fileURLToPath(
  new URL('../../../daemon/core/src/validator_embedded/validator.mjs', import.meta.url),
);
const VALIDATOR_LOADER = fileURLToPath(
  new URL('../../../scripts/validate-ds-loader.mjs', import.meta.url),
);

type HealthRow = FunctionReturnType<typeof api.designSystemHealth.listForHealthCheck>['page'][number];

export interface ValidatorResult {
  ok: boolean;
  phase: 'yaml' | 'resolver' | 'peers' | 'none';
  errors: Array<{ path: string; message: string; hintTitle?: string; hintSuggestion?: string }>;
}

export interface HealthStatus extends ValidatorResult {
  checkedAt: number;
  source: 'server-health';
}

/**
 * The status to write for one design system, or null to leave it alone.
 *
 * - A validator that could not run (`null`) says nothing about the design
 *   system, so the old status stays.
 * - A live-source design system that has never published keeps its failure.
 *   A passing manifest does not mean the canvas has anything to render.
 * - A verdict that has not changed is not written again.
 */
export function healthStatusToWrite(
  row: Pick<HealthRow, 'previousOk' | 'live' | 'hasPublishedBundle'>,
  result: ValidatorResult | null,
  now: number,
): HealthStatus | null {
  if (!result) return null;
  if (result.ok && row.live && !row.hasPublishedBundle) return null;
  if (row.previousOk === result.ok) return null;
  return {
    ok: result.ok,
    phase: result.phase,
    errors: result.errors.map((e) => ({
      path: e.path,
      message: e.message,
      ...(e.hintTitle !== undefined ? { hintTitle: e.hintTitle } : {}),
      ...(e.hintSuggestion !== undefined ? { hintSuggestion: e.hintSuggestion } : {}),
    })),
    checkedAt: now,
    source: 'server-health',
  };
}

/**
 * Read the validator's output. Exit 2, or output that is not a result, means
 * the validator could not run, and gives null.
 */
export function parseValidatorOutput(code: number | null, stdout: string): ValidatorResult | null {
  if (code !== 0 && code !== 1) return null;
  const parsed = pickLastJsonLine(stdout) as Partial<ValidatorResult> | null;
  if (!parsed || typeof parsed.ok !== 'boolean' || typeof parsed.phase !== 'string') return null;
  if (!Array.isArray(parsed.errors)) return null;
  return { ok: parsed.ok, phase: parsed.phase, errors: parsed.errors };
}

/** Run the validator bundle on one YAML body in a child Node process. */
async function validate(yaml: string): Promise<ValidatorResult | null> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        `--experimental-loader=${VALIDATOR_LOADER}`,
        '--no-warnings=ExperimentalWarning',
        VALIDATOR_BUNDLE,
        '--stdin-json',
      ],
      { env: buildChildEnv(), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => child.kill('SIGKILL'), VALIDATOR_TIMEOUT_MS);
    child.on('error', (err) => {
      clearTimeout(timer);
      log.warn('ds health: validator did not start', { error: describeError(err) });
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const result = parseValidatorOutput(code, stdout);
      if (!result) {
        log.warn('ds health: validator could not run', { code, stderr: stderr.slice(-400) });
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ yaml, skipBundleFetch: false }));
  });
}

export interface DsHealthDeps {
  raw: ConvexHttpClient;
  serviceToken: string;
  isShuttingDown: () => boolean;
}

/** Check every design system once. Sequential, so one child runs at a time. */
export async function runHealthCheckOnce(deps: DsHealthDeps): Promise<void> {
  const { raw, serviceToken } = deps;
  let cursor: string | null = null;
  let checked = 0;
  let written = 0;
  for (;;) {
    const result: FunctionReturnType<typeof api.designSystemHealth.listForHealthCheck> =
      await raw.query(api.designSystemHealth.listForHealthCheck, {
        serviceToken,
        paginationOpts: { numItems: PAGE_SIZE, cursor },
      });
    for (const row of result.page) {
      if (deps.isShuttingDown()) return;
      checked += 1;
      const status = healthStatusToWrite(row, await validate(row.yaml), Date.now());
      if (!status) continue;
      try {
        await raw.mutation(api.designSystemHealth.recordHealthStatus, {
          serviceToken,
          designSystemId: row._id,
          status,
        });
        written += 1;
      } catch (err) {
        log.warn('ds health: could not write status', { id: row._id, error: describeError(err) });
      }
    }
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  log.info('ds health: check finished', { checked, written });
}

/**
 * Run the health check every `HEALTH_INTERVAL_MS` until shutdown. The first
 * check waits one interval, because each design system's status is already
 * current when the worker starts.
 */
export async function runDsHealthChecks(deps: DsHealthDeps): Promise<void> {
  let nextAt = Date.now() + HEALTH_INTERVAL_MS;
  while (!deps.isShuttingDown()) {
    if (Date.now() >= nextAt) {
      await runHealthCheckOnce(deps).catch((err) =>
        log.errorWithCause('ds health: check failed', err),
      );
      nextAt = Date.now() + HEALTH_INTERVAL_MS;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
