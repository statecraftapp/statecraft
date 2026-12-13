// Export-family tools (issue #186): read_design + the write set
// (write_file/delete_file/move_file, each gated by the two-gate allow-list) +
// verify (the declared verify command, capped + streak-guarded, cancel-pollable)
// + the terminal open_pr (refuses unless the last verify succeeded, then
// re-validates every staged path before building the commit). Repo-read tools
// come from ../outbound/repoTools.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v4';
import { betaZodTool, makeRepoReadTools, safeResolve } from '../outbound/repoTools.js';
import type { OutboundToolDef } from '../outbound/agentLoop.js';
import type { ProjectReadout } from '../outbound/readProject.js';
import type { ParsedDs } from '../yamlScope.js';
import { checkWritablePath, canonicalizeRel } from './writeGuard.js';
import { runVerify, type VerifySetupCommand } from './verifyRunner.js';
import type { PrRef, WriteEntry } from '../outbound/githubApi.js';
import type { GitWriteApi } from '../outbound/gitWriteApi.js';
import { buildStatecraftBanner, prependStatecraftBanner } from '../outbound/appUrl.js';
import { copiedImagesNote } from '../../../../convex/lib/handoffImages.js';
import { log } from '../log.js';

const MAX_VERIFY_ATTEMPTS = 5;
const MAX_SAME_CAUSE = 3;
const VERIFY_POLL_MS = 5_000;
const MAX_PR_BODY = 60_000; // GitHub caps PR bodies at 65,536

export type StagedEntry = { content: string } | { deleted: true };

export interface ExportToolContext {
  repoRoot: string;
  // Null when this run can't write back: a folder-served design system, or a
  // host with no change-request API. `open_pr` is withheld from the tool list
  // in that case rather than being present and failing.
  writeApi: GitWriteApi | null;
  baseBranch: string;
  workBranch: string;
  exportUnit: 'single' | 'feature' | 'component';
  /**
   * Repo-relative locations this run may write to (issue #164, risk 7).
   * Undefined = unscoped. Set for `component` runs to the component's own
   * source file plus its co-located styles.
   *
   * Comes from the run row, resolved before the run starts, like
   * `allowDependencyChanges`. If the agent could set or widen it, it would be
   * self-authorising and would buy nothing.
   */
  allowedPathPrefixes?: readonly string[];
  design: ProjectReadout;
  parsedDs: ParsedDs | null;
  // Prototype identity, surfaced to the model (read_design) so it can orient an
  // unfamiliar reviewer, and used to build the deterministic prototype link
  // prepended to the PR description.
  projectUrl: string;
  projectName?: string;
  projectGoal?: string;
  allowDependencyChanges: boolean;
  verifyCommands?: string[];
  // In-memory staged file set: the source of truth for the open_pr commit.
  // write/delete/move mutate both this map and the working tree (so verify
  // sees the changes).
  staged: Map<string, StagedEntry>;
  lastVerifyOk: { value: boolean };
  verifyAttempts: { count: number };
  recentCauses: { values: string[] };
  // Poll for cancel while a verify subprocess runs.
  getStatus: () => Promise<{ status: string } | null>;
  // Reflect the verifying / opening_pr sub-phases on the run row so the
  // stepper is accurate. Best-effort: never throws into the tool.
  setStatus: (status: string, phase: string) => Promise<void>;
  outcome: { pr?: PrRef; fatalError?: string };
  recordPr: (pr: PrRef, files: string[]) => Promise<void>;
  /**
   * Record the command the last verify needs run first, or `null` when it
   * needs none, so the run page can show it. Best-effort.
   */
  recordVerifySetupCommand?: (command: VerifySetupCommand | null) => Promise<void>;
  /**
   * The design's images, copied into the repository before the agent started
   * (`handoffImages.ts`). `open_pr` commits them with the agent's files. They
   * skip the write gate, which allows source files only, because their paths
   * come from the run and Statecraft rather than from the agent.
   */
  images?: { folder: string; files: Array<{ path: string; bytes: Buffer }> };
}

export function makeExportTools(ctx: ExportToolContext): OutboundToolDef[] {
  const repo = makeRepoReadTools(ctx.repoRoot);

  const readDesign = betaZodTool({
    name: 'read_design',
    description:
      'Return the Statecraft design you are exporting: states (screens) with their source, the transitions between them, and the design-system component scope to reconcile against the repo. Trusted Statecraft data — call this first.',
    inputSchema: z.object({}),
    run: async () => {
      return JSON.stringify(
        {
          project: {
            name: ctx.projectName ?? null,
            goal: ctx.projectGoal ?? null,
            url: ctx.projectUrl,
          },
          exportUnit: ctx.exportUnit,
          framework: ctx.parsedDs?.framework ?? 'react',
          states: ctx.design.states.map((s) => ({ id: s.id, name: s.name, source: s.code })),
          transitions: ctx.design.transitions.map((t) => ({ from: t.fromStateId, to: t.toStateId, label: t.label })),
          images: ctx.images?.files.length
            ? {
                files: ctx.images.files.map((f) => f.path),
                note: `${copiedImagesNote(ctx.images.folder)} The files are already in the repository and are included with your changes.`,
              }
            : undefined,
          designSystem: ctx.parsedDs
            ? {
                scope: ctx.parsedDs.scope,
                scopeNamespaces: ctx.parsedDs.scopeNamespaces,
                bundleExports: ctx.parsedDs.bundleExports,
                components: ctx.parsedDs.components,
              }
            : null,
        },
        null,
        2,
      );
    },
  });

  // One closure, both gates: write-time (below) and the staged-path
  // re-validation inside `open_pr`. Adding the path scope here therefore
  // tightens both at once, and it still applies to stop-after-verify preview
  // runs (issue #164), which never reach `open_pr` and so never hit gate 2.
  // A preview writes to a clone that gets built and served to the whole
  // workspace: a real output path even though nothing is pushed, so
  // write-time gating has to carry the weight.
  const gate = (relPath: string): string | null => {
    const res = checkWritablePath(relPath, ctx.allowDependencyChanges, ctx.allowedPathPrefixes);
    return res.ok ? null : res.reason ?? 'not writable';
  };

  const writeFile = betaZodTool({
    name: 'write_file',
    description:
      'Create or overwrite a file (repo-relative path). Writes must match the repo conventions. Blocked: .github/**, lockfiles + package.json (unless dependency changes were allowed), secrets, and non-source extensions.',
    inputSchema: z.object({ path: z.string(), content: z.string() }),
    run: async ({ path: relPath, content }: { path: string; content: string }) => {
      const reason = gate(relPath);
      if (reason) return JSON.stringify({ ok: false, error: 'write_rejected', path: relPath, hint: reason });
      let abs: string;
      try {
        abs = safeResolve(ctx.repoRoot, relPath);
      } catch (err) {
        return JSON.stringify({ ok: false, error: 'write_rejected', path: relPath, hint: String(err) });
      }
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
      ctx.staged.set(canonicalizeRel(relPath), { content });
      ctx.lastVerifyOk.value = false; // a change invalidates the last verify
      return JSON.stringify({ ok: true, path: relPath, bytes: content.length });
    },
  });

  const deleteFile = betaZodTool({
    name: 'delete_file',
    description: 'Delete a file (repo-relative path). Same allow-list as write_file.',
    inputSchema: z.object({ path: z.string() }),
    run: async ({ path: relPath }: { path: string }) => {
      const reason = gate(relPath);
      if (reason) return JSON.stringify({ ok: false, error: 'delete_rejected', path: relPath, hint: reason });
      try {
        const abs = safeResolve(ctx.repoRoot, relPath);
        await fs.rm(abs, { force: true });
      } catch (err) {
        return JSON.stringify({ ok: false, error: 'delete_rejected', path: relPath, hint: String(err) });
      }
      ctx.staged.set(canonicalizeRel(relPath), { deleted: true });
      ctx.lastVerifyOk.value = false;
      return JSON.stringify({ ok: true, path: relPath, deleted: true });
    },
  });

  const moveFile = betaZodTool({
    name: 'move_file',
    description: 'Move/rename a file. Both source and destination are checked against the allow-list.',
    inputSchema: z.object({ from: z.string(), to: z.string() }),
    run: async ({ from, to }: { from: string; to: string }) => {
      const rf = gate(from);
      if (rf) return JSON.stringify({ ok: false, error: 'move_rejected', path: from, hint: rf });
      const rt = gate(to);
      if (rt) return JSON.stringify({ ok: false, error: 'move_rejected', path: to, hint: rt });
      try {
        const absFrom = safeResolve(ctx.repoRoot, from);
        const absTo = safeResolve(ctx.repoRoot, to);
        const content = await fs.readFile(absFrom, 'utf8');
        await fs.mkdir(path.dirname(absTo), { recursive: true });
        await fs.writeFile(absTo, content, 'utf8');
        await fs.rm(absFrom, { force: true });
        ctx.staged.set(canonicalizeRel(to), { content });
        ctx.staged.set(canonicalizeRel(from), { deleted: true });
        ctx.lastVerifyOk.value = false;
        return JSON.stringify({ ok: true, from, to });
      } catch (err) {
        return JSON.stringify({ ok: false, error: 'move_rejected', hint: String(err) });
      }
    },
  });

  const verify = betaZodTool({
    name: 'verify',
    description:
      "Install packages, then run the verify command the repo or the handoff declares, and return the first failure with its errors. Fix the reported files, then verify again. If no verify command is declared, verify passes without checking anything and says so. You MUST reach a passing verify before open_pr will accept.",
    inputSchema: z.object({}),
    run: async () => {
      if (ctx.verifyAttempts.count >= MAX_VERIFY_ATTEMPTS) {
        return JSON.stringify({
          ok: false,
          error: 'attempt_cap_reached',
          hint: `You've run verify ${MAX_VERIFY_ATTEMPTS} times. Stop iterating and report the remaining blocker in your final message.`,
        });
      }
      // Same-cause streak guard: if the last N verifies failed on the same
      // classified cause, bail so we don't burn tokens re-hitting a wall.
      const recent = ctx.recentCauses.values;
      if (
        recent.length >= MAX_SAME_CAUSE &&
        recent.slice(-MAX_SAME_CAUSE).every((c) => c === recent[recent.length - 1])
      ) {
        return JSON.stringify({
          ok: false,
          error: 'same_cause_streak',
          stuckCause: recent[recent.length - 1],
          hint: `Your last ${MAX_SAME_CAUSE} verifies failed the same way (${recent[recent.length - 1]}). Change your approach or report the blocker.`,
        });
      }
      ctx.verifyAttempts.count++;
      await ctx.setStatus('verifying', 'verifying');

      const cancelController = new AbortController();
      const poller = setInterval(() => {
        ctx
          .getStatus()
          .then((s) => {
            if (s?.status === 'cancel_requested' && !cancelController.signal.aborted) cancelController.abort();
          })
          .catch(() => {});
      }, VERIFY_POLL_MS);

      try {
        const result = await runVerify({
          repoRoot: ctx.repoRoot,
          overrideCommands: ctx.verifyCommands,
          allowDependencyChanges: ctx.allowDependencyChanges,
          signal: cancelController.signal,
        });
        ctx.lastVerifyOk.value = result.ok;
        await ctx.recordVerifySetupCommand?.(result.setupCommand ?? null).catch(() => {});
        // The streak guard tracks consecutive failure causes only. A passing
        // verify clears the streak; pushing a success sentinel would let three
        // passes read as a same-cause streak and spuriously block open_pr.
        if (result.ok) {
          ctx.recentCauses.values.length = 0;
        } else {
          ctx.recentCauses.values.push(result.classifiedError ?? result.phase);
        }
        return JSON.stringify(result);
      } finally {
        clearInterval(poller);
        await ctx.setStatus('generating', 'post_verify').catch(() => {});
      }
    },
  });

  const openPr = betaZodTool({
    name: 'open_pr',
    description:
      'Open (or update) the Pull Request with your staged changes. Refused unless your most recent verify passed. On a refinement turn this pushes onto the existing PR. You only supply title + body — the repo, branch, and base are fixed by the run.',
    inputSchema: z.object({ title: z.string().min(1).max(256), body: z.string().min(1) }),
    run: async ({ title, body }: { title: string; body: string }) => {
      if (!ctx.lastVerifyOk.value) {
        return JSON.stringify({
          ok: false,
          error: 'verify_required',
          hint: 'Run verify and get a passing result before opening the PR.',
        });
      }
      if (ctx.staged.size === 0) {
        return JSON.stringify({ ok: false, error: 'no_changes', hint: 'No files have been written yet.' });
      }
      if (body.length > MAX_PR_BODY) {
        return JSON.stringify({
          ok: false,
          error: 'body_too_long',
          hint: `The PR body is ${body.length} chars; keep it under ${MAX_PR_BODY}. Summarise — the code is in the diff, not the description.`,
        });
      }
      // Gate 2: independently re-validate every staged path (defense in depth
      // in case the write-time gate is ever bypassed).
      const files: WriteEntry[] = [];
      for (const [rel, entry] of ctx.staged) {
        const reason = gate(rel);
        if (reason) {
          return JSON.stringify({ ok: false, error: 'staged_path_rejected', path: rel, hint: reason });
        }
        if ('deleted' in entry) files.push({ path: rel, deleted: true });
        else files.push({ path: rel, content: entry.content });
      }
      for (const image of ctx.images?.files ?? []) {
        if (ctx.staged.has(image.path)) continue;
        files.push({ path: image.path, content: image.bytes.toString('base64'), encoding: 'base64' });
      }
      await ctx.setStatus('opening_pr', 'opening_pr');
      // Prepend the deterministic prototype-link banner to the PR *description*
      // only; the commit message stays `title`. Guaranteed regardless of what
      // the model wrote; the length guard above keeps prBody under GitHub's cap.
      const prBody = prependStatecraftBanner(
        body,
        buildStatecraftBanner({ url: ctx.projectUrl, name: ctx.projectName, goal: ctx.projectGoal }),
      );
      try {
        const pr = await ctx.writeApi!.openChangeRequest({
          baseBranch: ctx.baseBranch,
          workBranch: ctx.workBranch,
          files,
          commitMessage: title,
          title,
          body: prBody,
        });
        ctx.outcome.pr = pr;
        await ctx.recordPr(pr, files.map((f) => f.path));
        return JSON.stringify({ ok: true, prNumber: pr.number, prUrl: pr.url, branch: pr.branch });
      } catch (err) {
        const classified = ctx.writeApi!.classifyError(err, 'change_request');
        log.error('open_pr failed', {
          host: ctx.writeApi!.hostLabel,
          code: classified.code,
          error: classified.message,
        });
        if (classified.code === 'forbidden_needs_write') ctx.outcome.fatalError = classified.message;
        return JSON.stringify({ ok: false, error: classified.code, hint: classified.message });
      }
    },
  });

  return [
    repo.readPackageJson,
    repo.listFiles,
    repo.readFile,
    repo.grepTool,
    readDesign,
    writeFile,
    deleteFile,
    moveFile,
    verify,
    openPr,
  ];
}
