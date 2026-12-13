// Phase 3: invoke the `statecraft` daemon binary in build-only publish mode
// to verify the agent's proposedConfig actually builds against the cloned
// repo (full install + Vite bundle, no upload).
//
// The binary is supplied via STATECRAFT_BIN (set in the worker's Dockerfile)
// or falls back to `statecraft` on PATH (works for local `npm run dev` since
// the engineer has the daemon installed). All install / build hygiene lives
// in the Rust binary. We write the manifest, spawn, capture the structured
// JSON on stdout, and translate it into the agent's BuildAttempt shape.
//
// Tailwind config (`tailwindMode` / `tailwindGlobalsCss` / `tailwindConfig` /
// `tailwindContent`) is plumbed through: the manifest carries a
// `tailwind.build:` block (emitted by the shared `renderCiBuildBlocks`, nested
// to match what the Rust daemon parses) and the daemon wires it into the
// bundle build.

import { spawn } from 'node:child_process';
import { buildChildEnv } from '../childEnv.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { collectDescendants, killSurvivors } from './procTree.js';
import { renderDsComponents, type ComponentRenderResult } from '../renderHarness.js';
import {
  applyRuntimeProbe,
  scanFreeIdentifiers,
  type FreeIdentifierScan,
} from './freeIdentifiers.js';
import { componentInsertSnippet, renderCiBuildBlocks } from './manifest.js';
import { ignoreLocalScratch, localScratchDir } from '../localFolder.js';
import { resolveInside } from '../pathInside.js';
import { keepOfferedCommand, type OfferedSetupCommand } from './setupCommand.js';
import type {
  BuildAttemptInput,
  ProposedComponent,
  ProposedConfigPatch,
} from '../convexClient.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';

// Manifest keys a CLI older than `since` silently ignores.
//
// `daemon/core/src/live_source/manifest.rs` has no `deny_unknown_fields`, so an
// older binary handed a key it does not know silently drops it: the install
// succeeds, the build succeeds, and the failure appears as a runtime
// `X is not defined` with nothing pointing at the cause. That is how
// `frameInstall` shipped unnoticed against a 3.6.1 binary, with every plugin
// library rendering unstyled and no error anywhere. Bump this whenever a new key
// is added, in the same commit.
//
// Gated per key rather than per run. A blanket `version < X ⇒ refuse` turns a
// release-ordering slip into a total outage, because the worker image pulls the
// latest published Linux CLI, so deploying the worker before the CLI release
// lands would fail every import, including the majority that use none of these
// keys. Refusing only the runs whose config depends on a key the binary cannot
// read limits the effect to the affected repos.
//
// `frameInstall` / `frameInstallSource` landed in an unreleased 3.6.2, which by
// version alone is indistinguishable from a released `tray-v3.6.2` without them.
// The 3.6.3 bump makes them gateable.
const VERSION_GATED_KEYS: Array<{ key: string; since: string; needs: (c: ProposedConfigPatch) => boolean }> = [
  {
    // A 3.7.0 or older binary has no `install.registry`. It is not in that
    // binary's known-key list either, so it warns rather than going silent —
    // but the build still installs from the registry the repo's `.npmrc`
    // names, which is the one we have no token for, so it fails at install
    // with an auth error that says nothing about the key being dropped.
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
    needs: (c) => c.plugins != null || c.pluginsSource != null,
  },
  {
    key: 'build.extraPackages',
    since: '3.6.3',
    needs: (c) => c.extraPackages != null && Object.keys(c.extraPackages).length > 0,
  },
  {
    // A 3.6.4 binary has `peers` in SERVER_OWNED_KEYS and drops the key with
    // no warning. Since issue #280 inlining a private copy is the NORMAL
    // outcome for a live build, so that is no longer the harm; the harm is
    // narrower and still real. A peer names a package the repo does not
    // itself resolve — that is now the only reason to write one — so on a
    // 3.6.4 binary it is neither externalised nor inlinable and the build
    // fails to resolve it. Note also that the two binaries produce DIFFERENT
    // bundles from the same manifest: identity-only externals is not a
    // manifest key, so it cannot be gated and ships with the binary.
    key: 'peers',
    since: '3.6.5',
    needs: (c) => (c.peers?.length ?? 0) > 0,
  },
  {
    // An older binary's `AliasRaw` has a required `path`, so it fails with a
    // serde "missing field `path`" rather than dropping the key. That is loud
    // but names the wrong thing. Gate it so the message says what is wrong.
    key: 'aliases[].source',
    since: '3.6.3',
    needs: (c) => c.aliases?.some((a) => a.source != null) ?? false,
  },
  {
    // Same shape: an older binary's `BuildRaw.entry` is required, so it fails
    // with a serde error naming `entry` rather than explaining that the key
    // this config needs is new.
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
  const out = await spawnAndCollect(BIN, ['--version'], process.cwd(), 30_000);
  cliVersionCache =
    out.kind === 'ok' && out.exitCode === 0
      ? (/(\d+\.\d+\.\d+[\w.\-+]*)/.exec(`${out.stdout} ${out.stderr}`)?.[1] ?? null)
      : null;
  return cliVersionCache;
}

// 20 minutes, which covers full pnpm-workspace installs on large monorepos
// (dub: ~2.7GB node_modules across apps/* + packages/* + packages/embeds/*,
// 12-15min on shared-cpu-2x with a cold pnpm store) plus the Vite build
// itself. Smaller DSes finish in <2min so the cap is rarely hit; it covers the
// case where the agent is verifying against something genuinely big. The
// daemon's internal vite-build cap stays at 10 min, while this outer cap covers
// install + build + I/O together.
// Overridable so the containment behaviour (SIGTERM ladder + orphan sweep) can
// be exercised in seconds rather than twenty minutes. Not something to set in
// production.
const BUILD_TIMEOUT_MS = Number(process.env.DS_BUILD_TIMEOUT_MS ?? 20 * 60 * 1000);

export interface DryBuildOutcome {
  attempt: BuildAttemptInput;
  // Free-form fields the agent might want to see in the tool_result. Phase
  // 1's stub returned a fixed shape, and we keep it stable so the agent's
  // prompts do not need rewording each time the underlying binary's JSON
  // shape evolves.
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
    // Set when the render check failed at the bundle level: the bundle could
    // not be evaluated, typically because of an externalized peer the worker
    // runtime cannot resolve. One shared cause for all components rather than
    // N independent render errors, so the agent and the gate treat it as a
    // build blocker rather than advisory per-component noise.
    renderBundleError?: string;
    // The design system's own source that threw, as `file:line:col`, mapped
    // back through the build's source maps (issue #257). A module-scope side
    // effect that needs an installed plugin, such as a Pinia store call or a
    // router construction, throws while the module graph evaluates, and the
    // message alone names neither a file nor a library. Absent when the bundle
    // carries no maps.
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
  // spawnAndCollect listens and SIGTERMs the child immediately, then SIGKILLs
  // after a 5s grace.
  signal?: AbortSignal;
}): Promise<DryBuildOutcome> {
  const startedAtMs = Date.now();

  // The manifest only needs the build + cssEngine + tailwind + styleCache +
  // scope fields; the daemon's manifest loader ignores everything else. We
  // render a minimal valid shape rather than re-using the editor-side full
  // YAML because (a) the build path does not need source: / providers: / etc
  // and (b) the shorter file is faster to debug if the build fails.
  const manifestRel = '_statecraft_import.yaml';
  const outDir = opts.buildDir ?? opts.repoRoot;
  if (opts.buildDir) await fs.mkdir(opts.buildDir, { recursive: true });
  const manifestAbs = path.join(outDir, manifestRel);
  const manifest = renderMinimalManifest(opts.proposedConfig, opts.proposedComponents);
  await fs.writeFile(manifestAbs, manifest, 'utf8');

  // Where `--emit-bundle` drops the built bytes so we can headless-render
  // each component before they are cleaned up below. Lives in the repo root
  // alongside the manifest (ephemeral CI checkout, deleted in `finally`).
  const bundleJsAbs = path.join(outDir, '_statecraft_import_bundle.js');
  const bundleCssAbs = path.join(outDir, '_statecraft_import_bundle.css');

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


    const args = buildCliArgs(manifestAbs, opts.proposedConfig, bundleJsAbs, bundleCssAbs);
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

    const result = await spawnAndCollect(
      BIN,
      args,
      opts.repoRoot,
      BUILD_TIMEOUT_MS,
      opts.signal,
    );
    const completedAtMs = Date.now();
    if (localScratch) await ignoreLocalScratch(opts.repoRoot, localScratch).catch(() => false);

    if (result.kind === 'timeout') {
      // Surface the tail of stderr so the agent (and the user) can see
      // where the build was stuck. Install hangs are otherwise invisible.
      //
      // stderr alone is not enough. The daemon buffers its subprocess output
      // and only writes `<scratch>/install.log` on a non-zero exit, and a kill
      // is neither, so every timed-out build in production reported "(no
      // subprocess stderr captured)" and the agent had nothing to iterate on.
      // We also read whatever the daemon managed to flush to its scratch logs,
      // which the SIGTERM grace window above gives it a chance to write.
      const stderrTail = tailLines(stripAnsi(result.stderr), 50);
      const scratchLogs = localScratch
        ? await readScratchLogsIn([localScratch])
        : await readScratchLogs(opts.repoRoot, opts.proposedConfig.installCwd);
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

      // Render-validation: mount each included component against the bytes
      // we just built. Runs while the emitted bundle still exists (the
      // `finally` below deletes it). Wrapped so a harness fault never turns
      // a successful build into a failure, since render results are advisory.
      // The static free-identifier scan runs first, because its candidate
      // names are what the render check then probes for at runtime. The two
      // halves answer different questions: the scan finds names nothing writes
      // down, and the probe finds which of those the bundle defines itself as
      // it evaluates. Neither is trustworthy alone.
      const staticScan = await runFreeIdentifierScan(
        bundleJsAbs,
        opts.proposedConfig,
        opts.attemptId,
      );

      const {
        renderResults,
        renderSkipped,
        renderBundleError,
        renderBundleModule,
        definedGlobals,
      } = await runRenderCheck(
          bundleJsAbs,
          opts.proposedConfig,
          opts.proposedComponents,
          opts.attemptId,
          staticScan?.free.map((f) => f.name) ?? [],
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

      return {
        attempt: {
          attemptId: opts.attemptId,
          startedAtMs,
          completedAtMs,
          phase: 'done',
          ok: true,
        },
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
    // Agent-actionable nudge for the styleCache mismatch case. The daemon's
    // format_failure_detail is written for human CI users ("Edit the design
    // system's YAML"), which does not map directly to the agent's
    // propose_config tool. Detect that specific classified error and append an
    // explicit instruction so Sonnet does not have to infer the tool-call
    // mapping from prose. Mirrors the prompt's "Reacting to a styleCache
    // failure" section.
    // Statecraft-side toolchain failure: the daemon could not install its own
    // Vite toolchain because of the npm rollup-native `Invalid Version`
    // arborist bug, and its pnpm auto-retry also failed. No proposed_config
    // change fixes this.
    //
    // The `extraPackages` ERESOLVE arm below is the exception, and has to be
    // matched before the `startsWith('Build toolchain install')` catch-all
    // (the same reason the transient-ETARGET arm is). Those entries are merged
    // into the scratch `package.json`, so that failure is a config problem, and
    // the catch-all's "do not change proposed_config" made the agent abandon a
    // one-line manifest fix (issue #263).
    //
    // Everything else that starts with "Build toolchain install" is ours: the
    // scratch install is hardcoded to npm and `install.packageManager` only
    // governs the repo install. Without that nudge the agent retries try_build
    // until the same-cause streak short-circuits, then mislabels it "transient
    // infrastructure". Tell it to stop and report instead.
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
    await fs.unlink(bundleJsAbs).catch(() => undefined);
    await fs.unlink(bundleCssAbs).catch(() => undefined);
  }
}

// Static scan of the emitted bundle for names nothing defines. Never throws,
// for the same reason runRenderCheck does not: an advisory check must not be
// able to turn a successful build into a failed one.
async function runFreeIdentifierScan(
  bundleJsAbs: string,
  config: ProposedConfigPatch,
  attemptId: string,
): Promise<FreeIdentifierScan | undefined> {
  try {
    const scan = await scanFreeIdentifiers(bundleJsAbs, {
      defineKeys: (config.defines ?? []).map((d) => d.key),
    });
    log.info('ds: free-identifier scan complete', {
      attemptId,
      chunks: scan.chunksScanned,
      free: scan.free.length,
      guardedOnly: scan.guardedOnly.length,
      durationMs: scan.durationMs,
      skipped: scan.skipped,
    });
    return scan;
  } catch (err) {
    log.warn('ds: free-identifier scan threw — treating as skipped', {
      attemptId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

// Headless-render each included component against the emitted bundle. Never
// throws: a missing emit file (old CLI), an empty catalog, or any harness
// fault all resolve to a skipped check, so a successful build is never
// downgraded to a failure on render-validation grounds.
async function runRenderCheck(
  bundleJsAbs: string,
  config: ProposedConfigPatch,
  components: ProposedComponent[],
  attemptId: string,
  /** Candidate names from the static scan, probed on the realm after render. */
  probeGlobals: string[],
): Promise<{
  renderResults?: ComponentRenderResult[];
  renderSkipped?: boolean;
  renderBundleError?: string;
  renderBundleModule?: string;
  definedGlobals?: string[];
}> {
  const included = components.filter((c) => c.included);
  if (included.length === 0) {
    return { renderResults: undefined, renderSkipped: true };
  }
  // Old CLI with no `--emit-bundle`: the file will not exist. Skip rather than
  // report a spurious bundle_load_failed for every component.
  try {
    await fs.access(bundleJsAbs);
  } catch {
    log.info('ds: render check skipped — no emitted bundle (old CLI?)', { attemptId });
    return { renderResults: undefined, renderSkipped: true };
  }
  try {
    const run = await renderDsComponents({
      framework: config.framework ?? 'react',
      bundleJsPath: bundleJsAbs,
      components: included.map((c) => ({ name: c.name, snippet: componentInsertSnippet(c) })),
      probeGlobals,
    });
    const failed = run.results.filter((r) => !r.ok).length;
    log.info('ds: render check complete', { attemptId, total: run.results.length, failed });
    // `fatal` means the bundle itself could not load, so every component
    // failed from one shared cause, such as an externalized peer the worker
    // cannot resolve. Surface it as a single bundle-level error and keep the
    // per-component results so the badges still populate.
    return {
      renderResults: run.results,
      renderSkipped: false,
      renderBundleError: run.fatal?.message,
      renderBundleModule: run.fatal?.module,
      definedGlobals: run.definedGlobals,
    };
  } catch (err) {
    // A harness fault rather than a component render error, so do not penalise
    // the build. Log it and treat the check as skipped.
    log.warn('ds: render check threw — treating as skipped', {
      attemptId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { renderResults: undefined, renderSkipped: true };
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
function renderMinimalManifest(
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

  // build: / install: / tailwind.build: / cssEngine: / resolveConditions: /
  // aliases: / scssShared: / defines: are emitted by the shared
  // `renderCiBuildBlocks` (manifest.ts), so this try_build manifest and the
  // durable statecraft.yaml cannot drift on field shape. That is also what
  // makes Tailwind work here: the helper nests `tailwind.build:`, the only
  // shape the Rust daemon parses. A prior local flat `tailwind:\n  mode:`
  // block parsed as TailwindMode::None and shipped 0-byte-CSS bundles.
  lines.push(...renderCiBuildBlocks(config));
  lines.push('');

  // styleCache has to be emitted here for the daemon's styleCache mismatch
  // gate (run_ci_publish in daemon/core/src/publish.rs) to see the agent's
  // declared kind. Without it the daemon's `read_declared_kind` reads no
  // styleCache block and treats the manifest as `kind: none`, so the gate
  // fires every time regardless of what the agent proposed.
  //
  // A real publish takes the editor-format dsYaml via `--yaml-for-row`;
  // try_build's `--build-only` does not, so the manifest itself has to carry
  // styleCache for the gate to clear. The schema accepts both the bare
  // `kind: ...` form here and the editor-format `{ kind, key?, version? }`
  // discriminated union elsewhere.
  if (config.styleCache && config.styleCache !== 'none') {
    lines.push('styleCache:');
    lines.push(`  kind: ${config.styleCache}`);
    lines.push('');
  }

  // `peers:` likewise, and for the same class of reason: the daemon reads it
  // (issue #276) to externalise each specifier AND to tell the bundle-load
  // check not to measure that specifier against the host pin's export table.
  // Omitting it here would make try_build refuse exactly the bundles the
  // durable manifest builds fine — a v6 styled-components library failing on
  // `does not provide an export named 'styled'` after the agent had already
  // written the correct fix. Emitted by hand rather than through
  // `renderCiBuildBlocks` because `peers` is a shared key, not a CI-only one.
  if (config.peers && config.peers.length > 0) {
    lines.push('peers:');
    for (const peer of config.peers) {
      lines.push(`  - specifier: ${JSON.stringify(peer.specifier)}`);
      lines.push(`    url: ${JSON.stringify(peer.url)}`);
    }
    lines.push('');
  }

  // Scope can be empty; the daemon does not require it. An empty scope skips
  // the export/scope diff warning.
  // Curated component names become the scope list. Empty when the agent has
  // not called propose_components yet (early-iteration try_build). The
  // daemon's `extract_named_exports` diff fires when scope is non-empty and
  // surfaces "name in scope not in bundle exports" as a warning the worker
  // forwards to the agent, so the agent can catch typos or exports renamed on
  // the source side but not in the barrel before the real publish.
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
  // `--build-only` runs the full install and bundle build but skips the
  // Convex upload and slug-resolve. Renamed 2026-05 from `--dry-run`, which
  // now means "schema-validate the manifest only". The agent's try_build tool
  // needs the real build outcome to iterate on config (tailwind mode,
  // cssEngine, install-cwd), so it always wants the expensive verifier here
  // rather than the cheap validator.
  // The manifest the worker just wrote (renderMinimalManifest) is the single
  // source of truth for the build: install config, aliases, tailwind,
  // cssEngine, resolveConditions and defines all live in it (issue #49). The
  // publish CLI dropped its per-field build flags accordingly. The only
  // override left is `--skip-install`, which we forward when the agent set it
  // (redundant with the manifest's `install.skipInstall`, but harmless and
  // explicit about CI intent).
  const args = ['publish', '--build-only', '--manifest', manifestAbs];
  if (config.skipInstall) args.push('--skip-install');
  // Emit the built bytes so we can headless-render each component after the
  // build (render-validation feedback loop). An older CLI that does not know
  // `--emit-bundle` would reject the unknown flag, but the worker's Dockerfile
  // pins the CLI version, so by the time this flag ships the binary
  // understands it. If the file ends up absent post-build anyway, the render
  // check skips rather than false-alarms.
  args.push('--emit-bundle', bundleJsAbs, '--emit-css', bundleCssAbs);
  return args;
}

// Classify which phase a failure belongs to. The daemon's error titles are
// stable strings, mapped here onto the agent's narrower phase enum.
function classifyPhase(title: string): 'install' | 'build' | 'publish' | 'done' {
  const lower = title.toLowerCase();
  // Statecraft's own Vite-toolchain install (the npm rollup-native bug path)
  // is an install-phase failure even though the title does not lead with
  // "install" in a way the generic substring check guarantees.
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

type SpawnResult =
  | { kind: 'ok'; exitCode: number; stdout: string; stderr: string }
  | { kind: 'timeout'; stdout: string; stderr: string }
  | { kind: 'cancelled'; stdout: string; stderr: string }
  | { kind: 'spawn_failed'; message: string };

// Graceful-shutdown window for SIGTERM → SIGKILL on cancel. 5s is enough for
// pnpm to drain its in-flight network requests and close cleanly; longer and
// the user-perceived cancel feels broken.
const SIGTERM_GRACE_MS = 5_000;

// Graceful window on the timeout path, deliberately longer than the cancel
// one. It used to be an immediate SIGKILL, on the reasoning that anything past
// the cap is stuck. That cost us a machine: SIGKILL gives the Rust daemon no
// chance to reap the install it spawned under `setsid`, and no chance to finish
// writing `install.log`, which is why every timed-out build reported "(no
// subprocess stderr captured)". 20s lets the daemon's own SIGTERM handler run
// its 10s group shutdown and still leaves headroom.
const TIMEOUT_GRACE_MS = 20_000;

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
    // Snapshot of the build's descendants, taken before the first signal. See
    // procTree.ts: once `statecraft` dies its grandchildren reparent to PID 1
    // and become unfindable, so the snapshot has to happen first.
    let descendants: number[] = [];

    const child = spawn(bin, args, {
      cwd,
      // The build runs the repository's own code; see childEnv.ts.
      env: buildChildEnv({ STATECRAFT_NON_INTERACTIVE: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      // Put the child in its own process group so `process.kill(-pid)` below
      // addresses a real group. Without this the child shares the worker's
      // pgid, `-pid` names a group that does not exist, the call throws ESRCH,
      // and the catch below silently degrades to killing the one process,
      // which is how a killed build kept running for 2.5 hours. `detached`
      // does not detach the pipes (stdout/stderr still stream and `close`
      // still fires), and we deliberately do not `unref()`: the handle must
      // stay referenced or this promise never settles.
      detached: true,
    });

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (typeof child.pid === 'number') {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // the child may already be dead, so swallow this
        }
      }
    };

    // Kill anything that outlived the group signal. The repo install runs under
    // its own session (the daemon spawns it via `group_spawn`), so the group
    // signal above provably does not reach it.
    const sweepSurvivors = (reason: string) => {
      if (descendants.length === 0) return;
      const killed = killSurvivors(descendants);
      if (killed.length > 0) {
        log.warn('ds: killed orphaned build processes the group signal missed', {
          reason,
          pids: killed,
        });
      }
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'spawn_failed', message: err.message });
    });

    let timeoutKillTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      void (async () => {
        // Snapshot first; see the `descendants` declaration above.
        descendants = await collectDescendants(child.pid ?? -1);
        // SIGTERM so the daemon can shut down its own build groups and flush
        // its logs, then SIGKILL, then sweep whatever survived both.
        killGroup('SIGTERM');
        timeoutKillTimer = setTimeout(() => {
          if (!settled) killGroup('SIGKILL');
          sweepSurvivors('timeout');
        }, TIMEOUT_GRACE_MS);
      })();
    }, timeoutMs);

    // Cancellation path: SIGTERM first, then SIGKILL after the grace window.
    // It differs from the timeout path because cancel is a user-initiated
    // graceful stop rather than an "obviously stuck" condition.
    let onAbort: (() => void) | undefined;
    let killGraceTimer: NodeJS.Timeout | undefined;
    if (signal) {
      onAbort = () => {
        if (settled || cancelled || timedOut) return;
        cancelled = true;
        void (async () => {
          descendants = await collectDescendants(child.pid ?? -1);
          killGroup('SIGTERM');
          killGraceTimer = setTimeout(() => {
            if (!settled) killGroup('SIGKILL');
            sweepSurvivors('cancel');
          }, SIGTERM_GRACE_MS);
        })();
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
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
      if (timeoutKillTimer) clearTimeout(timeoutKillTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      // `statecraft` exiting does not mean its install exited, since that runs
      // in a separate session. Sweep on the way out too, because grandchildren
      // can be spawned between the snapshot and the group signal.
      if (timedOut || cancelled) sweepSurvivors('close');
      if (cancelled) {
        resolve({ kind: 'cancelled', stdout, stderr });
      } else if (timedOut) {
        resolve({ kind: 'timeout', stdout, stderr });
      } else {
        resolve({
          kind: 'ok',
          exitCode: typeof code === 'number' ? code : -1,
          stdout,
          stderr,
        });
      }
    });
  });
}

// The daemon's CI build scratch, `<repo>/.statecraft-ci-build/<slug>/`
// (publish.rs). We do not know the slug here, because the minimal try_build
// manifest does not carry one, so glob a level. Best-effort throughout: on a
// timeout these files are the only post-mortem there is, but a missing one is
// not itself an error.
const CI_SCRATCH_DIR = '.statecraft-ci-build';
const SCRATCH_LOGS = ['install.log', 'workspace-build.log', 'build.log'] as const;

/**
 * Collect the daemon's build logs out of the scratch tree.
 *
 * Looks in the scratch base and one level down, because the daemon puts them
 * in either place depending on whether the manifest named a slug: the scratch
 * is `<repo>/.statecraft-ci-build/<slug>/`, and `renderMinimalManifest` emits
 * no `slug:`, so it collapses to the base directory. Reading only the
 * `<slug>/` level (as this did until 2026-09-01) meant the DS-import path
 * never surfaced `install.log` at all, so an install that crashed inside pnpm
 * left the agent with only the classifier's summary and the wrong cause.
 *
 * `installCwd` is the second base for the same reason. The daemon nests the
 * scratch under it when the app lives in a subdirectory (`scratch_dir_for` in
 * `bundler.rs`), so anchoring only on the repo root would return `''` for the
 * repos this branch set out to support: the same invisible-log failure, one
 * config field along.
 */
async function readScratchLogs(repoRoot: string, installCwd?: string): Promise<string> {
  const bases = [path.join(repoRoot, CI_SCRATCH_DIR)];
  if (installCwd && installCwd !== '.' && installCwd !== '') {
    // Never read logs from outside the repository.
    const inside = resolveInside(repoRoot, installCwd);
    if (inside) bases.push(path.join(inside, CI_SCRATCH_DIR));
  }
  return readScratchLogsIn(bases);
}

/**
 * The CLI's error title for a build that needs a command run in the user's
 * folder first, such as a package install. The same string as
 * `FOLDER_SETUP_NEEDED_TITLE` in `daemon/core/src/importer/bundler.rs`.
 */
export const FOLDER_SETUP_NEEDED_TITLE = 'Folder needs setting up';

/**
 * CLI arguments that build the user's folder in place. Relative manifest paths
 * resolve against the folder, the scratch is the one `localScratchDir` names,
 * and the build runs no install, workspace build or codegen in the folder.
 */
/**
 * Tells `statecraft publish` the repository is a clone or copy the worker
 * made. The CLI then records each finished install there and installs again
 * when the record is missing. Never passed for the user's own folder.
 */
export const STATECRAFT_CLONE_FLAG = '--statecraft-clone';

export function localFolderArgs(repoRoot: string, scratch: string): string[] {
  return ['--repo-root', repoRoot, '--scratch-dir', scratch, '--leave-repo-unchanged'];
}

async function readScratchLogsIn(bases: string[]): Promise<string> {
  const chunks: string[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    let dirs: string[];
    try {
      const entries = await fs.readdir(base, { withFileTypes: true });
      dirs = [base, ...entries.filter((e) => e.isDirectory()).map((e) => path.join(base, e.name))];
    } catch {
      continue; // this base does not exist; the other one may
    }
    for (const dir of dirs) {
      for (const name of SCRATCH_LOGS) {
        const file = path.join(dir, name);
        if (seen.has(file)) continue;
        seen.add(file);
        try {
          const body = await fs.readFile(file, 'utf8');
          const tail = tailLines(stripAnsi(body), 40);
          if (tail) chunks.push(`\n\n--- last 40 lines of ${name} ---\n${tail}`);
        } catch {
          // log not written for this phase, which is expected; keep going
        }
      }
    }
  }
  return chunks.join('');
}

// Strip ANSI color/cursor escape sequences. pnpm and npm color their output by
// default, which clutters the captured stderr.
function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

function tailLines(s: string, n: number): string {
  const lines = s.split(/\r?\n/);
  return lines.slice(-n).join('\n').trim();
}
