// Per-run dispatcher for the user-confirmed real publish step. Runs in
// the same worker process as `processDsRun` (the agent loop) but on a
// distinct queue: see the `publish` claim in convex/workerClaims.ts.
//
// Lifecycle:
//   claimed (status=publishing) → clone repo → pre-create DS row → mint
//   bundle:publish token → spawn real `statecraft publish` → on success
//   call completePublishRun (DS becomes renderable), on failure call
//   failPublishRun. The bundle:publish token is revoked in both terminal
//   paths via the tokenId returned from mintPublishTokenForRun.
//
// Why a separate processor: the agent loop (`processDsRun`) is
// Anthropic-token-heavy and ANT-API bound; the publish step is bundler-
// heavy and shell-spawn bound. Their failure modes barely overlap, so
// splitting them keeps each handler readable. Same worker still polls
// both queues; see services/journey-worker/src/index.ts.
//
// The real publish itself is a child `statecraft publish` (no flags, real
// publish) invoked via spawnAndCollect. Same SIGTERM-grace +
// cancel-signal plumbing as bundlerRunner, so a user-clicked cancel
// during publish lands cleanly within ~5s.

import { spawn } from 'node:child_process';
import { buildChildEnv } from '../childEnv.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import type { ClaimedDsRun, ConvexClientWrapper } from '../convexClient.js';
import {
  RepoCloneError,
  cloneTargetFor,
  credentialFrom,
  shallowCloneRepo,
} from '../repoIngest/git.js';
import { toRepoRef } from '../../../../convex/lib/repoCredential.js';
import { checkoutRelativePath, prReviewManifestMissingMessage } from '../../../../convex/lib/prReviewChildSource.js';
import { materializeFolderToTemp } from './materializeFolder.js';
import { FOLDER_SETUP_NEEDED_TITLE, STATECRAFT_CLONE_FLAG, localFolderArgs } from './bundlerRunner.js';
import { keepOfferedCommand, type OfferedSetupCommand } from './setupCommand.js';
import {
  FOLDER_PATH_NOT_RECORDED_MESSAGE,
  LocalFolderMissingError,
  folderPathNotRecorded,
  localBuildDir,
  dsRunStatusReader,
  removeLocalBuildDirIfEnded,
  localFolderPathFor,
  localPublishRoot,
  localScratchDir,
  ignoreLocalScratch,
  resolveLocalFolder,
} from '../localFolder.js';
import { workerCacheDir } from '../config.js';
import type { Id } from '../../../../convex/_generated/dataModel.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';

// 30 min: covers dub-sized monorepos (full pnpm install + Vite build +
// bundle upload). The agent's `try_build` is capped at 10 min separately
// because the agent iterates; publish is a single shot.
const PUBLISH_TIMEOUT_MS = 30 * 60 * 1000;

const SIGTERM_GRACE_MS = 5_000;

export async function processPublishRun(
  client: ConvexClientWrapper,
  serviceToken: string,
  folderRelayUrl: string | null,
  run: ClaimedDsRun,
): Promise<void> {
  log.info('ds-publish: claimed run', {
    runId: run._id,
    repo: run.repoSource.repo ?? run.repoSource.label,
  });

  // Helpers used by every terminal branch, set up early so we don't
  // need to thread tokenId through nested catches.
  let mintedTokenId: Id<'workspaceApiTokens'> | undefined;
  const failTerminal = async (
    lastError: string,
    classifiedHint?: string,
    setupCommand?: OfferedSetupCommand,
  ) => {
    try {
      await client.failPublishRun(
        serviceToken,
        run._id,
        lastError,
        classifiedHint,
        mintedTokenId,
        run.attemptId,
        setupCommand,
      );
    } catch (e) {
      log.error('ds-publish: failPublishRun call failed', {
        runId: run._id,
        error: String(e),
      });
    }
  };

  // -- Resolve the repo tree: github clone, or issue-#223 folder materialize --
  // For a folder run the analyze socket closed long ago, so the editor re-serves
  // the folder (resume_folder_import_serve) when the user confirms publish; we
  // re-materialize it into a temp tree so the real `statecraft publish` runs
  // against a real tree exactly like the clone path.
  let cloneDir: string;
  let cleanupClone: () => Promise<void> = async () => undefined;
  // Local mode: publish builds the user's folder in place. The manifests go
  // into this Statecraft-owned directory and the scratch into the folder's
  // git-ignored `.statecraft-live-build/`. See `localFolder.ts`.
  let buildDir: string | undefined;
  const localPath = run.repoSource.kind === 'folder' ? localFolderPathFor(run) : null;
  if (localPath) {
    try {
      cloneDir = await resolveLocalFolder(localPath);
      buildDir = await localBuildDir(workerCacheDir(), run._id, dsRunStatusReader(client, serviceToken));
    } catch (err) {
      await failTerminal(
        err instanceof Error ? err.message : String(err),
        err instanceof LocalFolderMissingError ? 'folder_missing' : 'folder_read_failed',
      );
      return;
    }
    log.info('ds-publish: building local folder in place', { runId: run._id, repoRoot: cloneDir });
  } else if (run.repoSource.kind === 'folder') {
    // Local mode reads folders directly, and this run has no recorded path.
    if (folderPathNotRecorded(run)) {
      await failTerminal(FOLDER_PATH_NOT_RECORDED_MESSAGE, 'folder_path_not_recorded');
      return;
    }
    if (!folderRelayUrl) {
      await failTerminal(
        'This worker is not configured for folder import (FOLDER_RELAY_URL is unset).',
        'folder_relay_unconfigured',
      );
      return;
    }
    if (!run.attemptId) {
      await failTerminal(
        'Folder-import run has no attemptId at publish time.',
        'folder_missing_attempt',
      );
      return;
    }
    try {
      const mat = await materializeFolderToTemp({
        relayUrl: folderRelayUrl,
        runId: run._id,
        serviceToken,
        attemptId: run.attemptId,
      });
      cloneDir = mat.repoRoot;
      cleanupClone = mat.cleanup;
    } catch (err) {
      await failTerminal(
        `Could not read the folder from your machine to publish: ${err instanceof Error ? err.message : String(err)}. Make sure the Statecraft desktop app stayed open, then try publishing again.`,
        'folder_connect_failed',
      );
      return;
    }
    log.info('ds-publish: materialized folder', { runId: run._id, repoRoot: cloneDir });
  } else {
    // A clonable remote: GitHub or any other HTTPS host (issue #207).
    const target = cloneTargetFor(toRepoRef(run.repoSource));
    if (!target) {
      await failTerminal(
        `repoSource.kind is ${run.repoSource.kind} but it carries no repository path.`,
        'invalid_repo',
      );
      return;
    }

    let credentialResult;
    try {
      credentialResult = await client.getDsRepoCredentialForRun(serviceToken, run._id);
    } catch (err) {
      await failTerminal(
        `Failed to resolve the credential for ${target.host}: ${String(err)}`,
        'repo_credential_fetch_failed',
      );
      return;
    }
    // No credential, or an unusable one, is not fatal: public repos clone
    // anonymously on every host. A private repo then fails in the clone below
    // with the right remedy for that host (classifyCloneError).
    const credential = credentialFrom(credentialResult);

    try {
      const cloned = await shallowCloneRepo({
        ...target,
        ref: run.repoSource.ref,
        credential,
        runId: run._id,
      });
      cloneDir = cloned.repoRoot;
      cleanupClone = cloned.cleanup;
    } catch (err) {
      if (err instanceof RepoCloneError) {
        await failTerminal(err.message, err.kind);
      } else {
        await failTerminal(`Repo clone failed: ${String(err)}`, 'clone_unknown');
      }
      return;
    }
    log.info('ds-publish: cloned repo', { runId: run._id, repoRoot: cloneDir });
  }

  try {
    // -- Pre-create the DS row + mint the bundle:publish token --------------
    // Both can throw; both happen before the expensive spawn, so failures
    // here mark the run failed cheaply.
    const prepared = await client.prepareImportDesignSystemRow(
      serviceToken,
      run._id,
    );
    log.info('ds-publish: prepared DS row', {
      runId: run._id,
      designSystemId: prepared.designSystemId,
      slug: prepared.slug,
    });

    const minted = await client.mintPublishTokenForRun(serviceToken, run._id);
    mintedTokenId = minted.tokenId;
    log.info('ds-publish: minted bundle:publish token', {
      runId: run._id,
      tokenId: minted.tokenId,
    });

    // -- Resolve the manifest the CLI will read ----------------------------
    // statecraft.yaml: CI-format (build / install / tailwind / cssEngine /
    // resolveConditions). Fed to --manifest. The CLI reads `build:` for
    // entry + framework + frame; everything else feeds the bundler.
    //
    // Two paths:
    //   (a) Agent-driven DS-import: `generatedManifest` was rendered by the
    //       analyze loop. Write it next to the clone (it doesn't exist as a
    //       file in the repo yet). Also write `_dsyaml.yaml` for --yaml-for-row.
    //   (b) PR-review DS-build: the PR's repo already has `statecraft.yaml`
    //       checked in (the canonical row was published from it). Use the
    //       file in the clone directly + skip --yaml-for-row so the daemon
    //       derives editor-format yaml from the manifest (the same path a
    //       human CI publish takes).
    let manifestPath: string;
    let dsYamlPath: string | undefined;
    if (run.prReviewParentId) {
      // `statecraft pr-review --manifest` records the manifest's path when it
      // is in a package folder, as it is in most monorepos.
      const manifestRel =
        run.prReviewManifestPath === undefined ? 'statecraft.yaml' : checkoutRelativePath(run.prReviewManifestPath);
      const repoManifest = manifestRel === null ? null : path.join(cloneDir, manifestRel);
      try {
        if (repoManifest === null) throw new Error('outside the checkout');
        await fs.access(repoManifest);
      } catch {
        await failTerminal(prReviewManifestMissingMessage(run.prReviewManifestPath), 'missing_repo_manifest');
        return;
      }
      manifestPath = repoManifest;
      dsYamlPath = undefined;
      log.info('ds-publish: PR-review branch — using repo manifest', {
        runId: run._id,
        manifestPath,
      });
    } else {
      manifestPath = path.join(buildDir ?? cloneDir, '_statecraft_publish.yaml');
      dsYamlPath = path.join(buildDir ?? cloneDir, '_dsyaml.yaml');
      const statecraftYaml = run.generatedManifest?.statecraftYaml;
      const dsYaml = run.generatedManifest?.dsYaml;
      if (!statecraftYaml || !dsYaml) {
        await failTerminal(
          'Run has no generatedManifest staged — refusing to spawn publish.',
          'missing_manifest',
        );
        return;
      }
      await fs.writeFile(manifestPath, statecraftYaml, 'utf8');
      await fs.writeFile(dsYamlPath, dsYaml, 'utf8');
    }

    // -- Spawn the real `statecraft publish` --------------------------------
    let localScratch: string | undefined;
    const args = buildPublishArgs(
      manifestPath,
      dsYamlPath,
      prepared.slug,
      run.proposedConfig ?? {},
    );
    if (buildDir) {
      const installCwd = run.proposedConfig?.installCwd;
      // The CLI creates the scratch, and only after its check for a folder
      // that needs setting up. Nothing is written to the folder before that.
      // A PR review's manifest is in the checkout, often in a package folder.
      // Its paths resolve from that folder, as in the daemon's live build.
      const publishRoot = localPublishRoot(cloneDir, run.prReviewParentId ? manifestPath : undefined);
      localScratch = localScratchDir(publishRoot, typeof installCwd === 'string' ? installCwd : undefined);
      args.push(...localFolderArgs(publishRoot, localScratch));
    } else {
      // The worker's own clone or materialized copy, never the user's folder.
      args.push(STATECRAFT_CLONE_FLAG);
    }
    log.info('ds-publish: invoking statecraft publish (real)', {
      runId: run._id,
      bin: BIN,
      args,
    });

    const result = await spawnAndCollect(BIN, args, cloneDir, minted.token, {
      timeoutMs: PUBLISH_TIMEOUT_MS,
    });
    if (localScratch) await ignoreLocalScratch(cloneDir, localScratch).catch(() => false);

    if (result.kind === 'timeout') {
      await failTerminal(
        `Publish exceeded ${PUBLISH_TIMEOUT_MS / 1000}s wall-clock cap. Last stderr lines:\n\n${tailLines(stripAnsi(result.stderr), 50)}`,
        'publish_timeout',
      );
      return;
    }
    if (result.kind === 'spawn_failed') {
      await failTerminal(
        `Failed to spawn ${BIN}: ${result.message}`,
        'binary_not_found',
      );
      return;
    }
    // ok branch: parse the last JSON line from stdout
    const lastJson = pickLastJsonLine(result.stdout);
    if (!lastJson) {
      await failTerminal(
        `\`statecraft publish\` exited with code ${result.exitCode} but emitted no JSON status line. stderr (last 50 lines):\n\n${tailLines(stripAnsi(result.stderr), 50)}`,
        'no_status_emitted',
      );
      return;
    }
    const payload = lastJson as Record<string, unknown>;
    const status = String(payload.status ?? '');
    if (status === 'published' || status === 'nochange') {
      // Real publish landed. The CLI's `publishLiveManifestViaToken`
      // call already attached the bundle storage ids to the row we
      // pre-created. Patch the run as done + revoke the token.
      await client.completePublishRun(
        serviceToken,
        run._id,
        prepared.designSystemId,
        mintedTokenId,
      );
      log.info('ds-publish: success', {
        runId: run._id,
        designSystemId: prepared.designSystemId,
        status,
      });
      return;
    }
    // status: 'failed'. Extract classifier from the daemon's payload.
    const err = (payload.error ?? {}) as {
      title?: string;
      detail?: string;
      suggestion?: string;
    };
    // Local mode: an offered command, such as the folder's install command,
    // goes on the run for the page to show with a button. The manifest is
    // kept so the daemon can check the command against it before running it.
    const setupCommand = buildDir
      ? await keepOfferedCommand(buildDir, manifestPath, payload.error)
      : undefined;
    if (buildDir && err.title === FOLDER_SETUP_NEEDED_TITLE && err.detail) {
      await failTerminal(err.detail, 'folder_setup_needed', setupCommand);
      return;
    }
    const detail = [err.detail, err.suggestion].filter(Boolean).join('\n\n');
    await failTerminal(
      detail || `statecraft publish failed (status: ${status}).`,
      err.title ?? 'publish_failed',
      setupCommand,
    );
  } catch (err) {
    log.error('ds-publish: unexpected error', {
      runId: run._id,
      error: String(err),
    });
    await failTerminal(
      `Unexpected error during publish: ${String(err)}`,
      'unknown_error',
    );
  } finally {
    // Best-effort cleanup of the clone directory via the cleanup hook
    // shallowCloneGithubRepo returned. Failure to clean is a log line,
    // not a user-visible error.
    try {
      await cleanupClone();
    } catch (e) {
      log.error('ds-publish: cleanup failed', {
        runId: run._id,
        cloneDir,
        error: String(e),
      });
    }
    // Local mode: the run has ended, whatever the outcome, so its build
    // directory goes too.
    if (buildDir) {
      await removeLocalBuildDirIfEnded(workerCacheDir(), run._id, async () =>
        (await client.getDsRunStatus(serviceToken, run._id))?.status,
      );
    }
  }
}

// -- helpers -----------------------------------------------------------------

function buildPublishArgs(
  manifestPath: string,
  yamlForRowPath: string | undefined,
  slug: string,
  config: Record<string, unknown>,
): string[] {
  // Real publish: no `--dry-run` / `--build-only`, just `publish` +
  // slug + manifest. `--yaml-for-row` keeps the row's yaml in editor
  // format (so DesignSystemYamlZ parses cleanly) instead of letting the
  // CLI derive it from the CI manifest. Build config (install /
  // package-manager / resolveConditions / etc.) comes from the manifest
  // itself now (issue #49; the agent renders it into statecraft.yaml via
  // renderStatecraftYaml), so the publish CLI no longer takes those flags;
  // the only override left is `--skip-install`. Token is passed via env
  // (STATECRAFT_TOKEN) to keep it off /proc cmdline.
  //
  // PR-review path: `yamlForRowPath` is undefined and we let the daemon
  // derive the row's yaml from the manifest (same as a human CI publish).
  // The daemon's strip_ci_only_blocks + rewrite_import_seed_preamble path
  // produces the editor-format yaml from the repo's checked-in manifest.
  const args = [
    'publish',
    '--slug',
    slug,
    '--manifest',
    manifestPath,
  ];
  if (yamlForRowPath) {
    args.push('--yaml-for-row', yamlForRowPath);
  }
  if (config.skipInstall === true) args.push('--skip-install');
  return args;
}

export type SpawnOutcome =
  | { kind: 'ok'; exitCode: number; stdout: string; stderr: string }
  | { kind: 'timeout'; stdout: string; stderr: string }
  | { kind: 'spawn_failed'; message: string };

export function spawnAndCollect(
  bin: string,
  args: string[],
  cwd: string,
  token: string,
  opts: { timeoutMs: number },
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Token via env, never argv: keeps it off /proc/<pid>/cmdline
      // which is world-readable. Inherit PATH + a few others so node /
      // pnpm / yarn / npm resolve in the worker container.
      //
      // VITE_CONVEX_URL pins the CLI to the same deployment the worker is
      // talking to. The worker reads its deployment from `CONVEX_URL`, but
      // `statecraft publish` resolves the target from `VITE_CONVEX_URL` and
      // otherwise falls back to the binary's compiled-in DEFAULT_CONVEX_URL
      // (prod). Without this, a dev worker mints the publish token + the
      // pre-created DS row in dev Convex, then the spawned CLI hits prod,
      // where neither exists, and fails with "token isn't valid, or design
      // system doesn't exist". (In prod the baked-in default happens to
      // match, which is why this only bites locally.)
      // Only the publish token, which is bound to this one design system.
      // The build runs the repository's own code; see childEnv.ts.
      env: buildChildEnv({
        STATECRAFT_TOKEN: token,
        STATECRAFT_NON_INTERACTIVE: '1',
        VITE_CONVEX_URL: process.env.VITE_CONVEX_URL ?? process.env.CONVEX_URL ?? '',
      }),
      // Detached so we can SIGTERM the process group on timeout.
      detached: true,
    });

    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Group already gone.
      }
    };

    let killGraceTimer: NodeJS.Timeout | null = null;

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killGroup('SIGTERM');
      killGraceTimer = setTimeout(() => {
        if (!settled) killGroup('SIGKILL');
      }, SIGTERM_GRACE_MS);
    }, opts.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      resolve({
        kind: 'spawn_failed',
        message: err.message,
      });
    });

    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (timedOut) {
        resolve({ kind: 'timeout', stdout, stderr });
      } else {
        resolve({
          kind: 'ok',
          exitCode: code ?? -1,
          stdout,
          stderr,
        });
      }
    });
  });
}

export function pickLastJsonLine(stdout: string): unknown | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') && l.endsWith('}'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // try the next line up
    }
  }
  return null;
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function tailLines(s: string, n: number): string {
  const lines = s.split(/\r?\n/);
  return lines.slice(-n).join('\n');
}
