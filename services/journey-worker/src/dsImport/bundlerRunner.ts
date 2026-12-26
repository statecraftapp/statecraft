// Invokes the `statecraft` daemon binary (`STATECRAFT_BIN` or `statecraft` on
// PATH) in build-only publish mode to verify `proposedConfig` against a cloned
// repo, translating its structured stdout JSON into `BuildAttemptInput`.
// Tailwind build settings are emitted via shared `renderCiBuildBlocks`.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { buildsAreSeparate, openTree, runBuild, startBuild, type BuildResult } from '../buildHost/index.js';
import { checkBundle, readBuildLogs } from '../buildTasks/index.js';
import { stripAnsi, tailLines } from '../buildTasks/buildLogs.js';
import type { ComponentRenderResult } from '../renderHarness.js';
import { applyRuntimeProbe, type FreeIdentifierScan } from './freeIdentifiers.js';
import { componentInsertSnippet, renderCiBuildBlocks } from './manifest.js';
import { ignoreLocalScratch, localScratchDir } from '../localFolder.js';
import { resolveInside, writeInside } from '../pathInside.js';
import { keepOfferedCommand, type OfferedSetupCommand } from './setupCommand.js';
import type {
  BuildAttemptInput,
  ProposedComponent,
  ProposedConfigPatch,
} from '../backendClient.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';

// Manifest keys that a CLI older than `since` silently ignores
// (`daemon/core/src/live_source/manifest.rs` has no `deny_unknown_fields`).
// Gated per-key so deploying the worker ahead of a CLI release only blocks
// runs that need the new key. Bump when adding keys.
const VERSION_GATED_KEYS: Array<{ key: string; since: string; needs: (c: ProposedConfigPatch) => boolean }> = [
  {
    // Binaries <= 3.7.0 lack `install.registry` and fall back to the repo's
    // `.npmrc` registry, failing install with an uninformative auth error.
    key: 'install.registry',
    since: '3.7.1',
    needs: (c) => c.registry != null && Object.keys(c.registry).length > 0,
  },
  {
    key: 'build.frameInstall / build.frameInstallSource',
    since: '3.6.3',
    needs: (c) => c.frameInstall != null || c.frameInstallSource != null,
  },
  {
    key: 'build.plugins / build.pluginsSource',
    since: '3.6.3',
    needs: (c) => (!c.bundler || c.bundler === 'legacy') && (c.plugins != null || c.pluginsSource != null),
  },
  {
    key: 'build.extraPackages',
    since: '3.6.3',
    needs: (c) =>
      (!c.bundler || c.bundler === 'legacy') &&
      c.extraPackages != null &&
      Object.keys(c.extraPackages).length > 0,
  },
  {
    // 3.6.4 drops `peers` without warning, causing builds with unresolved
    // external peers to fail.
    key: 'peers',
    since: '3.6.5',
    needs: (c) => (c.peers?.length ?? 0) > 0,
  },
  {
    // Older binaries require `AliasRaw.path` and fail with a misleading serde error.
    key: 'aliases[].source',
    since: '3.6.3',
    needs: (c) => c.aliases?.some((a) => a.source != null) ?? false,
  },
  {
    // Older binaries require `BuildRaw.entry` and fail with a misleading serde error.
    key: 'build.entrySource',
    since: '3.6.3',
    needs: (c) => c.entrySource != null,
  },
];

/** `3.6.10` sorts above `3.6.9`; a non-numeric part sorts as 0. */
function versionAtLeast(actual: string, required: string): boolean {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/, '')
      .split(/[.\-+]/)
      .map((p) => (/^\d+$/.test(p) ? Number(p) : 0));
  const a = parse(actual);
  const r = parse(required);
  for (let i = 0; i < Math.max(a.length, r.length); i += 1) {
    const x = a[i] ?? 0;
    const y = r[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/**
 * Read `statecraft --version` once per process. `null` when the binary cannot
 * be run at all. That failure has its own, better error on the build path, so
 * this must not pre-empt it.
 */
let cliVersionCache: string | null | undefined;
async function readCliVersion(): Promise<string | null> {
  if (cliVersionCache !== undefined) return cliVersionCache;
  const out = await runStatecraft(['--version'], process.cwd(), 30_000);
  cliVersionCache =
    out.kind === 'ok' && out.exitCode === 0
      ? (/(\d+\.\d+\.\d+[\w.\-+]*)/.exec(`${out.stdout} ${out.stderr}`)?.[1] ?? null)
      : null;
  return cliVersionCache;
}

// 20-minute outer cap covering install + build + I/O (the daemon's internal
// vite-build cap is 10 minutes). Overridable via `DS_BUILD_TIMEOUT_MS` for tests.
const BUILD_TIMEOUT_MS = Number(process.env.DS_BUILD_TIMEOUT_MS ?? 20 * 60 * 1000);

export const STAGED_DIR_NAME = '_statecraft_import_staged';
export const STAGED_META_FILE = 'staged-meta.json';

export interface StagedBuildArtifact {
  buildConfigHash: string;
  /** Directory holding the clean map-free bundle files (in `tree.root`). */
  stagedDir: string;
  jsHash: string;
  cssHash?: string;
  jsSize: number;
  cssSize?: number;
  bundleExports: string[];
  packageExports: Array<{ name: string; package: string }>;
  hasFrame: boolean;
  entryPath: string;
  contentHash?: string;
  isMultiAsset: boolean;
  assets: Array<{ path: string; contentType: string; size: number }>;
}

/**
 * Canonical SHA-256 hash of every config input that affects the built JS/CSS
 * bundle (`renderCiBuildBlocks(config)` + `styleCache` + `peers` + `framework`).
 * Non-build metadata (name, docs, tokens, typography, component descriptions)
 * is intentionally excluded so editing those after `try_build` does not
 * invalidate the staged bundle.
 */
export function computeBuildConfigHash(config: ProposedConfigPatch): string {
  const buildBlocks = renderCiBuildBlocks(config).join('\n');
  const styleCache =
    config.styleCache && config.styleCache !== 'none' ? config.styleCache : 'none';
  const peers = [...(config.peers ?? [])]
    .map((p) => ({ specifier: p.specifier, url: p.url }))
    .sort(
      (a, b) =>
        a.specifier.localeCompare(b.specifier) || a.url.localeCompare(b.url),
    );
  const framework = config.framework ?? 'react';

  const hash = createHash('sha256');
  hash.update(buildBlocks);
  hash.update('\0');
  hash.update(styleCache);
  hash.update('\0');
  hash.update(JSON.stringify(peers));
  hash.update('\0');
  hash.update(framework);
  return hash.digest('hex');
}

/**
 * Read a file from the build directory. In Local mode (same account) this reads
 * straight from disk; on a team server with separate build accounts it streams
 * raw bytes through `startBuild` without an 8 MB stdout truncation cap.
 */
export async function readBuildArtifactBytes(
  filePath: string,
  cwd: string,
): Promise<Buffer> {
  if (!buildsAreSeparate()) {
    return fs.readFile(filePath);
  }
  return new Promise<Buffer>((resolve, reject) => {
    const proc = startBuild({ bin: '/bin/cat', args: [filePath], cwd });
    const chunks: Buffer[] = [];
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.events.once('error', (err: Error) => reject(err));
    proc.events.once('close', (code: number | null) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(new Error(`Failed to read build artifact ${filePath} (exit ${code}): ${stderr.trim()}`));
      }
    });
    proc.endInput();
  });
}

async function readStagedBuildArtifact(
  stagedDir: string,
  buildConfigHash: string,
): Promise<StagedBuildArtifact | undefined> {
  const metaPath = path.join(stagedDir, STAGED_META_FILE);
  let raw: Buffer;
  try {
    raw = await readBuildArtifactBytes(metaPath, stagedDir);
  } catch {
    // Older `statecraft` CLI binary that does not write staged-meta.json.
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as {
      jsHash?: unknown;
      cssHash?: unknown;
      jsSize?: unknown;
      cssSize?: unknown;
      bundleExports?: unknown;
      packageExports?: unknown;
      hasFrame?: unknown;
      entryPath?: unknown;
      contentHash?: unknown;
      isMultiAsset?: unknown;
      assets?: unknown;
    };
    if (
      typeof parsed.jsHash !== 'string' ||
      !parsed.jsHash ||
      typeof parsed.jsSize !== 'number' ||
      typeof parsed.entryPath !== 'string' ||
      !parsed.entryPath ||
      !Array.isArray(parsed.bundleExports) ||
      !Array.isArray(parsed.assets)
    ) {
      return undefined;
    }
    const assets = (parsed.assets as Array<Record<string, unknown>>)
      .filter(
        (a): a is { path: string; contentType: string; size: number } =>
          typeof a.path === 'string' &&
          !a.path.toLowerCase().endsWith('.map') &&
          !a.path.includes('..') &&
          typeof a.contentType === 'string' &&
          typeof a.size === 'number',
      )
      .map((a) => ({ path: a.path, contentType: a.contentType, size: a.size }));
    if (assets.length === 0) return undefined;
    const packageExports = Array.isArray(parsed.packageExports)
      ? (parsed.packageExports as Array<Record<string, unknown>>)
          .filter(
            (p): p is { name: string; package: string } =>
              typeof p.name === 'string' && typeof p.package === 'string',
          )
          .map((p) => ({ name: p.name, package: p.package }))
      : [];
    return {
      buildConfigHash,
      stagedDir,
      jsHash: parsed.jsHash,
      cssHash: typeof parsed.cssHash === 'string' ? parsed.cssHash : undefined,
      jsSize: parsed.jsSize,
      cssSize: typeof parsed.cssSize === 'number' ? parsed.cssSize : undefined,
      bundleExports: parsed.bundleExports.filter((e): e is string => typeof e === 'string'),
      packageExports,
      hasFrame: Boolean(parsed.hasFrame),
      entryPath: parsed.entryPath,
      contentHash: typeof parsed.contentHash === 'string' ? parsed.contentHash : undefined,
      isMultiAsset: Boolean(parsed.isMultiAsset),
      assets,
    };
  } catch (err) {
    log.warn('ds: failed to parse staged-meta.json', {
      metaPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

export interface DryBuildOutcome {
  attempt: BuildAttemptInput;
  /**
   * Clean publish-ready bundle metadata from `BuildOnly`'s `_statecraft_import_staged/`
   * directory. Kept out of `payload` so the agent's tool_result stays compact;
   * `processRun` uploads it on `finalize` when `buildConfigHash` still matches.
   */
  stagedBuild?: StagedBuildArtifact;
  // Stable tool_result shape for the agent, decoupled from the CLI's JSON output.
  payload: {
    ok: boolean;
    phase: 'install' | 'build' | 'publish' | 'done';
    classifiedError?: string;
    hint?: string;
    durationMs?: number;
    bytes?: { js?: number; css?: number };
    bundleExports?: string[];
    warnings?: Array<{ code: string; message: string }>;
    note?: string;
    // Headless render check of each included component against the just-
    // built bundle (only on a successful build, when the CLI emitted a
    // bundle via `--emit-bundle`). `undefined` when skipped, meaning an old
    // CLI with no emit or no included components, so the agent cannot mistake
    // "not checked" for "all clean". See renderHarness.renderDsComponents.
    renderResults?: ComponentRenderResult[];
    renderSkipped?: boolean;
    // Set when the bundle itself could not be evaluated (e.g. an externalized
    // peer missing from the worker runtime). Treated as a single build blocker.
    renderBundleError?: string;
    // Source-mapped `file:line:col` for a module-scope evaluation throw.
    // Absent when the bundle carries no source maps.
    renderBundleModule?: string;
    // Static scan of the emitted bundle for identifiers nothing defines. The
    // render check structurally cannot see this class, because a free variable
    // only throws when its code path runs. `undefined` when skipped (old CLI
    // with no emit), the same contract as renderResults.
    freeIdentifiers?: FreeIdentifierScan;
    // Local mode only: the build needs a command run in the user's folder
    // first. The message to show the user, which names the folder and the
    // commands. The run stops rather than letting the agent retry.
    folderSetupNeeded?: string;
    // The command that error offers the user to run, such as the folder's
    // install command. The build's manifest is kept so the daemon can check
    // the command against it (see `setupCommand.ts`).
    folderSetupCommand?: OfferedSetupCommand;
  };
}

export async function runDryBuild(opts: {
  repoRoot: string;
  // Local mode: `repoRoot` is the user's own folder. The manifest and the
  // built bundle go into this Statecraft-owned directory, and the scratch goes
  // into the folder's git-ignored `.statecraft-live-build/` (see
  // `localScratchDir`). The CLI reads the folder through `--repo-root`, reuses
  // its existing `node_modules` and installs nothing.
  buildDir?: string;
  proposedConfig: ProposedConfigPatch;
  // The agent's curated component list. Only `included: true` entries are
  // emitted into the minimal manifest's `scope:` block, which lets the daemon's
  // scope-vs-bundle-exports diff fire at try_build time so typos, renamed
  // exports and internal-only exports surface as warnings before the real
  // publish step. Without this the manifest's scope is `[]` and the diff is a
  // noop.
  proposedComponents: ProposedComponent[];
  attemptId: string;
  // Optional cancellation signal. The agent loop's blocking `await
  // runDryBuild(...)` makes mid-build cancel feel hung, since the turn-boundary
  // cancel check only fires after the await resolves. The tryBuild tool spawns
  // a parallel status-poller that aborts this signal on `cancel_requested`;
  // `runBuild` listens and SIGTERMs the build immediately, then SIGKILLs
  // after a 5s grace.
  signal?: AbortSignal;
}): Promise<DryBuildOutcome> {
  const startedAtMs = Date.now();

  // Emit a minimal manifest with only the fields `load_manifest` reads.
  const manifestRel = '_statecraft_import.yaml';
  const outDir = opts.buildDir ?? opts.repoRoot;
  if (opts.buildDir) await fs.mkdir(opts.buildDir, { recursive: true });
  const manifestAbs = path.join(outDir, manifestRel);
  const manifest = renderMinimalManifest(opts.proposedConfig, opts.proposedComponents);
  await writeInside(outDir, manifestRel, manifest);

  // Where `--emit-bundle` drops the built bytes so we can headless-render
  // each component before they are cleaned up below. Lives in the repo root
  // alongside the manifest (ephemeral CI checkout, deleted in `finally`).
  const bundleJsSource = path.join(outDir, '_statecraft_import_bundle.js');
  const bundleCssSource = path.join(outDir, '_statecraft_import_bundle.css');

  try {
    // Refuse to build against a binary that would drop keys we just wrote. The
    // alternative is a green build whose bundle throws at evaluation for no
    // visible reason.
    const cliVersion = await readCliVersion();
    const unsupported = cliVersion
      ? VERSION_GATED_KEYS.filter(
          (g) => g.needs(opts.proposedConfig) && !versionAtLeast(cliVersion, g.since),
        )
      : [];
    if (unsupported.length > 0) {
      const required = unsupported.map((g) => g.since).sort().pop();
      const hint =
        `Your config uses ${unsupported.map((g) => `\`${g.key}\``).join(' and ')}, which the ` +
        `build binary on this machine (statecraft ${cliVersion}) does not understand — it needs ` +
        `${required} or newer. An older binary ignores an unknown manifest key SILENTLY: the ` +
        `build would succeed and the bundle would then fail to render, with nothing naming the ` +
        `cause, so refusing here is the only honest option. This is an infrastructure problem, ` +
        `not a config problem: do NOT retry, and do NOT work around it by removing the key (a ` +
        `repo that needs it will not render without it). End your turn saying the build binary ` +
        `needs updating to ${required} or newer.`;
      const completedAtMs = Date.now();
      return {
        attempt: {
          attemptId: opts.attemptId,
          ok: false,
          phase: 'build',
          classifiedError: 'Statecraft CLI too old for this config',
          hint,
          startedAtMs,
          completedAtMs,
        },
        payload: {
          ok: false,
          phase: 'build',
          classifiedError: 'Statecraft CLI too old for this config',
          hint,
        },
      };
    }

    // The folder the build runs in. In Local mode the build directory is
    // outside the user's folder, and paths stay as they are.
    const tree = await openTree(opts.repoRoot);
    const bundleJsAbs = tree.path(bundleJsSource);
    const args = buildCliArgs(
      tree.path(manifestAbs),
      opts.proposedConfig,
      bundleJsAbs,
      tree.path(bundleCssSource),
    );
    const localScratch = opts.buildDir
      ? localScratchDir(opts.repoRoot, opts.proposedConfig.installCwd)
      : undefined;
    if (localScratch) {
      // The CLI creates the scratch, and only after its check for a folder
      // that needs setting up. Nothing is written to the folder before that.
      args.push(...localFolderArgs(opts.repoRoot, localScratch));
    } else {
      // The worker's own clone or materialized copy, never the user's folder.
      args.push(STATECRAFT_CLONE_FLAG);
    }
    log.info('ds: invoking statecraft publish --build-only', {
      attemptId: opts.attemptId,
      bin: BIN,
      args,
    });

    const result = withSourcePaths(
      await runStatecraft(args, tree.root, BUILD_TIMEOUT_MS, opts.signal),
      tree.toSourceText,
    );
    const completedAtMs = Date.now();
    if (localScratch) await ignoreLocalScratch(opts.repoRoot, localScratch).catch(() => false);

    if (result.kind === 'timeout') {
      // Surface stderr tail plus any scratch logs flushed during the SIGTERM
      // grace window (the daemon buffers subprocess output and only writes
      // `<scratch>/install.log` on exit).
      const stderrTail = tailLines(stripAnsi(result.stderr), 50);
      const scratchLogs = tree.toSourceText(
        await readBuildLogs(
          localScratch ? [localScratch] : scratchDirs(opts.repoRoot, opts.proposedConfig.installCwd).map(tree.path),
        ),
      );
      const evidence =
        (stderrTail ? `\n\n--- last 50 lines of subprocess stderr ---\n${stderrTail}` : '') +
        scratchLogs;
      return {
        attempt: {
          attemptId: opts.attemptId,
          startedAtMs,
          completedAtMs,
          phase: 'build',
          ok: false,
          classifiedError: 'build_timeout',
          hint:
            `The build exceeded ${BUILD_TIMEOUT_MS / 1000}s. Likely causes: a hung install step, an infinite loop in the bundler, or a postinstall script waiting for stdin. If the evidence below shows the INSTALL still running, the repo is too large to install whole — scope the install to the package that holds your entry (\`pnpm install --filter <pkg>...\`, \`yarn workspaces focus <pkg>\`) rather than setting skipInstall.` +
            (evidence || '\n\n(no subprocess output captured)'),
        },
        payload: {
          ok: false,
          phase: 'build',
          classifiedError: 'build_timeout',
          hint:
            `Build exceeded the ${BUILD_TIMEOUT_MS / 60_000}-minute wall-clock cap.` + evidence,
        },
      };
    }
    if (result.kind === 'cancelled') {
      // The user clicked cancel mid-build. The next agent-loop iteration will
      // see `cancel_requested` at its boundary check and exit, so this
      // outcome's contents are rarely read. Produce a meaningful shape anyway.
      return {
        attempt: {
          attemptId: opts.attemptId,
          startedAtMs,
          completedAtMs,
          phase: 'build',
          ok: false,
          classifiedError: 'cancelled',
          hint: 'Build cancelled by user.',
        },
        payload: {
          ok: false,
          phase: 'build',
          classifiedError: 'cancelled',
          hint: 'Build cancelled by user.',
        },
      };
    }
    if (result.kind === 'spawn_failed') {
      return {
        attempt: {
          attemptId: opts.attemptId,
          startedAtMs,
          completedAtMs,
          phase: 'install',
          ok: false,
          classifiedError: 'binary_not_found',
          hint: `Couldn't spawn \`${BIN}\`. In the worker container the Dockerfile must install the statecraft binary at /usr/local/bin/statecraft and set STATECRAFT_BIN. Locally, the engineer's machine needs the statecraft daemon CLI on PATH.`,
        },
        payload: {
          ok: false,
          phase: 'install',
          classifiedError: 'binary_not_found',
          hint: result.message,
        },
      };
    }

    // The CLI always emits one JSON object on stdout, even on failure. The
    // last line is the structured payload; everything before it is progress
    // chatter we keep for the logs.
    const lastJson = pickLastJsonLine(result.stdout);
    if (!lastJson) {
      return {
        attempt: {
          attemptId: opts.attemptId,
          startedAtMs,
          completedAtMs,
          phase: 'build',
          ok: false,
          classifiedError: 'no_status_emitted',
          hint: `\`${BIN}\` exited with code ${result.exitCode} but emitted no JSON status line. Stderr: ${result.stderr.slice(0, 400)}`,
        },
        payload: {
          ok: false,
          phase: 'build',
          classifiedError: 'no_status_emitted',
          hint: result.stderr.slice(0, 800),
        },
      };
    }

    // Translate the daemon's status shape into the agent's BuildAttempt
    // shape. `buildonly_ok` (emitted by `statecraft publish --build-only`)
    // becomes ok:true; failed becomes ok:false with the classifier fields
    // populated. `dryrun_ok` is accepted as a back-compat shim in case an
    // older CLI is on PATH during a transition release.
    const payload = lastJson as Record<string, unknown>;
    const status = String(payload.status ?? '');
    if (status === 'buildonly_ok' || status === 'dryrun_ok') {
      const bytes = (payload.bytes ?? {}) as { js?: number; css?: number };
      const exports = Array.isArray(payload.bundleExports)
        ? (payload.bundleExports as string[])
        : [];
      const warnings = Array.isArray(payload.warnings)
        ? (payload.warnings as Array<{ code: string; message: string }>)
        : [];

      // Run the static free-identifier scan before the render check so the
      // render harness can probe which flagged names the bundle defines at
      // runtime. Wrapped so harness faults never turn a passing build into a failure.
      const {
        staticScan,
        renderResults,
        renderSkipped,
        renderBundleError,
        renderBundleModule,
        definedGlobals,
      } = await runBundleChecks(
        bundleJsAbs,
        opts.proposedConfig,
        opts.proposedComponents,
        opts.attemptId,
        opts.signal,
      );

      const freeIdentifiers = staticScan
        ? applyRuntimeProbe(staticScan, definedGlobals)
        : undefined;
      if (freeIdentifiers?.clearedByRuntime?.length) {
        log.info('ds: runtime probe cleared free identifiers', {
          attemptId: opts.attemptId,
          cleared: freeIdentifiers.clearedByRuntime,
          remaining: freeIdentifiers.free.length,
        });
      }

      const buildConfigHash = computeBuildConfigHash(opts.proposedConfig);
      const stagedDir = path.join(path.dirname(bundleJsAbs), STAGED_DIR_NAME);
      const stagedBuild = await readStagedBuildArtifact(stagedDir, buildConfigHash);

      return {
        attempt: {
          attemptId: opts.attemptId,
          startedAtMs,
          completedAtMs,
          phase: 'done',
          ok: true,
          configHash: buildConfigHash,
        },
        stagedBuild,
        payload: {
          ok: true,
          phase: 'done',
          durationMs: Number(payload.durationMs ?? 0),
          bytes,
          bundleExports: exports,
          warnings,
          renderResults,
          renderSkipped,
          renderBundleError,
          renderBundleModule,
          freeIdentifiers,
        },
      };
    }
    // Anything else is a failure. The CLI's `status: 'failed'` payload
    // carries `error: { title, detail, suggestion }`.
    const err = (payload.error ?? {}) as {
      title?: string;
      detail?: string;
      suggestion?: string;
    };
    const baseHint = [err.detail, err.suggestion].filter(Boolean).join('\n\n');
    // Append agent-actionable guidance for specific daemon errors.
    // Order matters: transient-ETARGET and `extraPackages` ERESOLVE (which is a
    // user-fixable config issue merged into scratch package.json) must match
    // before the `startsWith('Build toolchain install')` catch-all.
    const hint =
      err.title === 'Design system style runtime not configured'
        ? `${baseHint}\n\nAGENT ACTION: extract the \`kind\` value from the styleCache snippet above (e.g. \`styled-components\`, \`emotion\`, \`antd-cssinjs\`, \`griffel\`, \`styletron\`) and call \`propose_config({ styleCache: '<kind>' })\`, then call try_build again. Do NOT finalize until this classifiedError clears — the publish will fail at the same gate.`
        : err.title === 'Build toolchain install hit a transient registry error'
          ? `${baseHint}\n\nAGENT ACTION: This is a TRANSIENT registry-propagation issue (npm ETARGET) while installing Statecraft's OWN Vite toolchain — NOT a repo-config problem and NOT a permanent toolchain bug. The daemon already auto-retried once with refreshed metadata. Do NOT loop try_build (the registry won't settle within seconds) and do NOT change proposed_config — but unlike a hard toolchain failure, the SAME config will succeed once the registry catches up. If you set an explicit \`vueVersion\`, verify it's a real published version. End your turn with a plain-text summary stating this was a transient registry-propagation issue that usually clears within a few minutes, and the user should simply re-run shortly.`
          : err.title ===
              'Build toolchain install hit a dependency conflict with your `extraPackages`'
            ? `${baseHint}\n\nAGENT ACTION: This one IS yours to fix. \`build.extraPackages\` entries are installed into the build scratch alongside Statecraft's own Vite toolchain, so an npm ERESOLVE there is usually one of YOUR pins conflicting with our Vite. Read the stderr above for the package it names, then call \`propose_config\` with that entry's range corrected — or with the entry removed entirely, which is right whenever you added it speculatively rather than to satisfy a bare import your own inline source makes. Then call try_build again. Do NOT report this as a Statecraft-side failure.`
          : err.title?.startsWith('Build toolchain install')
            ? `${baseHint}\n\nAGENT ACTION: This is a Statecraft-side build-toolchain INSTALL failure — the bundler installing its OWN Vite toolchain, NOT a repo-config problem. Do NOT retry try_build and do NOT change proposed_config: no config change can fix it (the scratch toolchain install is hardcoded to npm; \`install.packageManager\` only affects the repo install), and re-running will fail identically and waste your remaining attempts. End your turn now with a plain-text summary stating that Statecraft's own build toolchain failed to install and that the user should report the build log.`
            : baseHint;
    // Local mode: the folder needs a command run in it first. The run stops
    // and shows the CLI's message, which names the folder and the commands.
    const folderSetupNeeded =
      opts.buildDir && err.title === FOLDER_SETUP_NEEDED_TITLE ? err.detail ?? baseHint : undefined;
    const folderSetupCommand =
      opts.buildDir && folderSetupNeeded
        ? await keepOfferedCommand(opts.buildDir, manifestAbs, payload.error)
        : undefined;
    return {
      attempt: {
        attemptId: opts.attemptId,
        startedAtMs,
        completedAtMs,
        phase: classifyPhase(err.title ?? ''),
        ok: false,
        classifiedError: err.title ?? 'build_failed',
        hint,
      },
      payload: {
        ok: false,
        phase: classifyPhase(err.title ?? ''),
        classifiedError: err.title ?? 'build_failed',
        hint,
        folderSetupNeeded,
        folderSetupCommand,
      },
    };
  } finally {
    // Clean up the manifest and emitted bundle we wrote. Errors here are not
    // worth surfacing, because the next try_build (or the run cleanup)
    // overwrites anyway. The bundle bytes have already been render-checked
    // above by the time this runs.
    await fs.unlink(manifestAbs).catch(() => undefined);
    await fs.unlink(bundleJsSource).catch(() => undefined);
    await fs.unlink(bundleCssSource).catch(() => undefined);
  }
}

// Scan the emitted bundle for names nothing defines, and headless-render each
// included component against it. Both run the checks in a child process, in the
// build's account, because rendering runs the design system's own code. Never
// throws: a missing emit file (old CLI), an empty catalog, or any harness
// fault all resolve to a skipped check, so a successful build is never
// downgraded to a failure on render-validation grounds.
async function runBundleChecks(
  bundleJsAbs: string,
  config: ProposedConfigPatch,
  components: ProposedComponent[],
  attemptId: string,
  signal?: AbortSignal,
): Promise<{
  staticScan?: FreeIdentifierScan;
  renderResults?: ComponentRenderResult[];
  renderSkipped?: boolean;
  renderBundleError?: string;
  renderBundleModule?: string;
  definedGlobals?: string[];
}> {
  const included = components.filter((c) => c.included);
  try {
    const { scan, scanError, render, renderError } = await checkBundle(
      {
        bundleJsPath: bundleJsAbs,
        framework: config.framework ?? 'react',
        defineKeys: (config.defines ?? []).map((d) => d.key),
        components: included.map((c) => ({ name: c.name, snippet: componentInsertSnippet(c) })),
      },
      signal,
    );
    if (scan) {
      log.info('ds: free-identifier scan complete', {
        attemptId,
        chunks: scan.chunksScanned,
        free: scan.free.length,
        guardedOnly: scan.guardedOnly.length,
        durationMs: scan.durationMs,
        skipped: scan.skipped,
      });
    }
    if (scanError) log.warn('ds: free-identifier scan failed', { attemptId, error: scanError });
    if (renderError) log.warn('ds: render check failed', { attemptId, error: renderError });
    if (!render) return { staticScan: scan, renderSkipped: true };
    const failed = render.results.filter((r) => !r.ok).length;
    log.info('ds: render check complete', { attemptId, total: render.results.length, failed });
    // `fatal` means the bundle itself could not load, so every component
    // failed from one shared cause, such as an externalized peer the worker
    // cannot resolve. Surface it as a single bundle-level error and keep the
    // per-component results so the badges still populate.
    return {
      staticScan: scan,
      renderResults: render.results,
      renderSkipped: false,
      renderBundleError: render.fatal?.message,
      renderBundleModule: render.fatal?.module,
      definedGlobals: render.definedGlobals,
    };
  } catch (err) {
    log.warn('ds: bundle checks did not run', {
      attemptId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { renderSkipped: true };
  }
}

// -- helpers ----

// Minimal manifest the daemon's `load_manifest` accepts. `source:`, `name:`
// and friends are not parsed by load_manifest, which reads the build /
// install / scope / cssEngine / pandaConfig / tailwind / styleCache fields, so
// a stripped manifest works for dry-run / build-only. The top-level `install:`
// block (parse_install in manifest.rs) carries the agent's installCommand /
// packageManager / installCwd overrides into the repo install. Without it the
// daemon uses the `packageManager` field in package.json, and fails when that
// is missing too.
export function renderMinimalManifest(
  config: ProposedConfigPatch,
  components: ProposedComponent[],
): string {
  const lines: string[] = [];
  lines.push('# Auto-generated by statecraft journey-worker for dry-run build.');
  lines.push('# Discarded after the build exits. Do not commit.');
  lines.push('');

  // `source` is required by the editor-side Zod schema, but the daemon's
  // manifest loader does not read it. Setting it to `live: true` keeps the
  // manifest valid if a future loader path adds source checks.
  lines.push('source:');
  lines.push('  live: true');
  lines.push('');

  // Shared build blocks (`build:`, `install:`, `tailwind.build:`, `cssEngine:`,
  // `resolveConditions:`, `aliases:`, `scssShared:`, `defines:`) from
  // `renderCiBuildBlocks` so try_build and durable statecraft.yaml stay in sync.
  lines.push(...renderCiBuildBlocks(config));
  lines.push('');

  // Emit `styleCache` so `run_ci_publish`'s mismatch gate sees the declared
  // kind (`--build-only` does not pass `--yaml-for-row`).
  if (config.styleCache && config.styleCache !== 'none') {
    lines.push('styleCache:');
    lines.push(`  kind: ${config.styleCache}`);
    lines.push('');
  }

  // Emit `peers` so the daemon externalizes each specifier and skips checking
  // it against the host pin's export table.
  if (config.peers && config.peers.length > 0) {
    lines.push('peers:');
    for (const peer of config.peers) {
      lines.push(`  - specifier: ${JSON.stringify(peer.specifier)}`);
      lines.push(`    url: ${JSON.stringify(peer.url)}`);
    }
    lines.push('');
  }

  // Curated component names become `scope:`. Empty when `propose_components`
  // has not run yet (skips the daemon's scope-vs-exports diff warning).
  const includedNames = components.filter((c) => c.included).map((c) => c.name);
  if (includedNames.length === 0) {
    lines.push('scope: []');
  } else {
    lines.push('scope:');
    for (const name of includedNames) {
      lines.push(`  - ${yamlScalar(name)}`);
    }
  }

  return lines.join('\n') + '\n';
}

function yamlScalar(s: string): string {
  return /^[\w\-./]+$/.test(s) ? s : JSON.stringify(s);
}

function buildCliArgs(
  manifestAbs: string,
  config: ProposedConfigPatch,
  bundleJsAbs: string,
  bundleCssAbs: string,
): string[] {
  // `--build-only` runs the full install and bundle build without uploading.
  // All build settings live in the manifest; `--skip-install` is forwarded
  // explicitly when set.
  const args = ['publish', '--build-only', '--manifest', manifestAbs];
  if (config.skipInstall) args.push('--skip-install');
  // Emit built bundle files for post-build static and headless-render checks.
  args.push('--emit-bundle', bundleJsAbs, '--emit-css', bundleCssAbs);
  return args;
}

// Classify which phase a failure belongs to. The daemon's error titles are
// stable strings, mapped here onto the agent's narrower phase enum.
function classifyPhase(title: string): 'install' | 'build' | 'publish' | 'done' {
  const lower = title.toLowerCase();
  // Statecraft's own Vite-toolchain install is an install-phase failure even
  // when the title does not match the generic substring check.
  if (lower.includes('toolchain')) {
    return 'install';
  }
  if (lower.includes('install') || lower.includes('lockfile') || lower.includes('package manager')) {
    return 'install';
  }
  if (lower.includes('publish') || lower.includes('upload') || lower.includes('token')) {
    return 'publish';
  }
  return 'build';
}

function pickLastJsonLine(stdout: string): unknown | null {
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

// Time between SIGTERM and SIGKILL after a timeout. The daemon's own SIGTERM
// handler takes up to 10 seconds to stop the install it started and write its
// log, which is the only evidence of what a timed-out build was doing.
const TIMEOUT_GRACE_MS = 20_000;

/** Run the CLI in the build's account. It gets no tokens. */
function runStatecraft(
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BuildResult> {
  return runBuild({
    bin: BIN,
    args,
    cwd,
    env: { STATECRAFT_NON_INTERACTIVE: '1' },
    timeoutMs,
    graceMs: TIMEOUT_GRACE_MS,
    signal,
  });
}

/** The same result, naming the files as the agent knows them. */
function withSourcePaths(result: BuildResult, toSourceText: (text: string) => string): BuildResult {
  if (result.kind === 'spawn_failed') return result;
  return { ...result, stdout: toSourceText(result.stdout), stderr: toSourceText(result.stderr) };
}

// The daemon's CI build scratch, `<repo>/.statecraft-ci-build/<slug>/`
// (publish.rs). Minimal try_build manifests omit `slug`, so `readBuildLogs`
// checks one level down. Best-effort only.
const CI_SCRATCH_DIR = '.statecraft-ci-build';

/**
 * Candidate daemon build-log directories (`<repo>/.statecraft-ci-build`, plus
 * `<installCwd>/.statecraft-ci-build` when the app lives in a subdirectory).
 * `readBuildLogs` inspects each dir and one level down because minimal
 * manifests omit `slug:`, collapsing `<slug>/` to the base directory.
 */
function scratchDirs(repoRoot: string, installCwd?: string): string[] {
  const bases = [path.join(repoRoot, CI_SCRATCH_DIR)];
  if (installCwd && installCwd !== '.' && installCwd !== '') {
    // Never read logs from outside the repository.
    const inside = resolveInside(repoRoot, installCwd);
    if (inside) bases.push(path.join(inside, CI_SCRATCH_DIR));
  }
  return bases;
}

/**
 * The CLI's error title for a build that needs a command run in the user's
 * folder first, such as a package install. The same string as
 * `FOLDER_SETUP_NEEDED_TITLE` in `daemon/core/src/importer/bundler.rs`.
 */
export const FOLDER_SETUP_NEEDED_TITLE = 'Folder needs setting up';

/**
 * Tells `statecraft publish` the repository is a clone or copy the worker
 * made. The CLI then records each finished install there and installs again
 * when the record is missing. Never passed for the user's own folder.
 */
export const STATECRAFT_CLONE_FLAG = '--statecraft-clone';

/**
 * CLI arguments that build the user's folder in place. Relative manifest paths
 * resolve against the folder, the scratch is the one `localScratchDir` names,
 * and the build runs no install, workspace build or codegen in the folder.
 */
export function localFolderArgs(repoRoot: string, scratch: string): string[] {
  return ['--repo-root', repoRoot, '--scratch-dir', scratch, '--leave-repo-unchanged'];
}
