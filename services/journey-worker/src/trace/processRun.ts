// Trace run processor (issue #225).
//
// The inbound sibling of journey-import's targeted-extract path, minus the repo
// clone: capture a live web page into a computed-DOM digest (+ screenshot),
// then drive the SAME agent loop + ProjectMutator to materialize the page as a
// frame re-expressed in the user's design system. Reuses journey-import's yjs
// path verbatim through a run-surface adapter (`makeRunSurfaceClient` +
// `runSurfaceMutatorApi`) pointed at `api.traceRuns.*`.
//
// Lifecycle: capturing → building → idle (refinement re-enters at building).

import type { Id } from '../../../../convex/_generated/dataModel.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRunSurfaceClient,
  runSurfaceMutatorApi,
  type ConvexClientWrapper,
  type ClaimedTraceRun,
} from '../convexClient.js';
import { runAgent } from '../agentLoop.js';
import { LocalFsSource } from '../fileSource.js';
import { ProjectMutator } from '../projectMutator.js';
import { parseDs, type ParsedDs } from '../yamlScope.js';
import { renderStates, type StateRenderResult } from '../renderHarness.js';
import { log } from '../log.js';
import { capturePage, CaptureError, MAX_MODEL_IMAGE_BASE64 } from './capture.js';
import { buildTracePrompt, buildTraceRefinementPrompt } from './prompts.js';
import { traceOutcome } from './outcome.js';
import { recordFailure } from '../failRun.js';

export async function processTraceRun(
  base: ConvexClientWrapper,
  serviceToken: string,
  anthropicApiKey: string,
  workerName: string,
  run: ClaimedTraceRun,
): Promise<void> {
  // Run-surface adapter: appendTurn / updateRun / getRunStatus / drainQueued /
  // getDs / recordUsage all route to api.traceRuns.* through this client.
  const client = makeRunSurfaceClient(base, base.api.traceRuns);
  const runId = run._id;

  log.info('claimed trace run', {
    runId: run._id,
    captureKind: run.capture.kind,
    destination: run.destination.kind,
    framework: run.framework,
    refinement: !!run.projectId,
  });

  // -- Seed turnIndex past prior turns (refinement re-claim) ------------------
  let nextTurnIndex = 0;
  try {
    const prior = await client.listTurnsForRun(serviceToken, runId);
    if (prior.length > 0) {
      nextTurnIndex = prior.reduce((m, t) => (t.turnIndex > m ? t.turnIndex : m), -1) + 1;
    }
  } catch (err) {
    log.error('trace seed turnIndex failed (using 0)', { runId: run._id, error: String(err) });
  }
  const turnIndex = { next: nextTurnIndex };

  try {
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'worker_claimed', worker: workerName }),
    });
  } catch (err) {
    log.error('trace append boot turn failed', { runId: run._id, error: String(err) });
    return;
  }

  // -- BYO key handoff --------------------------------------------------------
  let runApiKey = anthropicApiKey;
  let runByoKey = false;
  try {
    const override = await base.getKeyOverrideForRun(serviceToken, run._id);
    if (override) {
      runApiKey = override;
      runByoKey = true;
    }
  } catch (err) {
    log.error('trace byo key lookup failed (using shared key)', { runId: run._id, error: String(err) });
  }

  // -- Load DS scope ----------------------------------------------------------
  let parsedDs: ParsedDs | null = null;
  try {
    const ds = await client.getDsForRun(serviceToken, runId);
    parsedDs = ds.yaml.trim() ? parseDs(ds) : null;
    if (parsedDs && parsedDs.framework !== run.framework) {
      await fail(client, serviceToken, runId, turnIndex, 'framework_mismatch',
        `Design system framework (${parsedDs.framework}) does not match run framework (${run.framework}).`);
      return;
    }
  } catch (err) {
    await fail(client, serviceToken, runId, turnIndex, 'ds_fetch_failed', `Failed to load design system: ${String(err)}`);
    return;
  }

  const isRefinement = !!run.projectId;
  if (isRefinement) {
    await processRefinement(base, client, serviceToken, run, runId, turnIndex, parsedDs, runApiKey);
    return;
  }

  // -- First build: capture the page -----------------------------------------
  await client.updateRun(serviceToken, runId, { currentPhase: 'capturing' });
  await client.appendTurn(serviceToken, runId, {
    turnIndex: turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({ phase: 'capturing', kind: run.capture.kind }),
  });

  // The claimed row already carries the full capture body (incl. pasted HTML /
  // the extension's pre-built digest). The `client` kind additionally needs the
  // signed URL of the screenshot the extension uploaded at create time, so the
  // capture step can fetch it for multimodal grounding.
  const capture = run.capture;
  let screenshotUrl: string | null = null;
  if (capture.kind === 'client') {
    try {
      const extras = (await base.raw.query(base.api.traceRuns.getCaptureForRun, {
        serviceToken,
        runId: run._id,
      })) as { screenshotUrl?: string | null };
      screenshotUrl = extras.screenshotUrl ?? null;
    } catch (err) {
      log.error('trace client screenshot url resolve failed', { runId: run._id, error: String(err) });
    }
  }

  let captured;
  try {
    captured = await capturePage({ ...capture, screenshotUrl });
  } catch (err) {
    const kind = err instanceof CaptureError ? `capture_${err.kind}` : 'capture_error';
    await fail(client, serviceToken, runId, turnIndex, kind, err instanceof Error ? err.message : String(err));
    return;
  }

  await client.appendTurn(serviceToken, runId, {
    turnIndex: turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({
      phase: 'captured',
      mode: captured.mode,
      title: captured.title ?? null,
      digestChars: captured.digest.length,
      hasScreenshot: !!captured.screenshot,
    }),
  });

  // Persist the screenshot + title (best-effort — never fails the run). The
  // `client` kind returns no `buffer` (the extension already uploaded the
  // screenshot at create time), so only upload when we produced the bytes here.
  if (captured.screenshot?.buffer) {
    try {
      const uploadUrl = (await base.raw.mutation(base.api.traceRuns.generateScreenshotUploadUrl, {
        serviceToken,
        runId: run._id,
      })) as string;
      const upRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: new Uint8Array(captured.screenshot.buffer),
      });
      const { storageId } = (await upRes.json()) as { storageId: string };
      await base.raw.mutation(base.api.traceRuns.attachScreenshot, {
        serviceToken,
        runId: run._id,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        storageId: storageId as any,
        title: captured.title,
      });
    } catch (err) {
      log.error('trace screenshot upload failed', { runId: run._id, error: String(err) });
    }
  } else if (captured.title) {
    // captureTitle isn't in journeyImports' RunPatch (the shared type), but the
    // traceRuns.update mutation accepts it — cast at this boundary.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await client.updateRun(serviceToken, runId, { captureTitle: captured.title } as any);
  }

  // -- Mint / attach the project ----------------------------------------------
  const mutator = new ProjectMutator(client, serviceToken, runId, runSurfaceMutatorApi(base.api.traceRuns));
  let baseStateCount = 0;
  try {
    if (run.destination.kind === 'existing-project') {
      const targetProjectId = run.destination.projectId;
      await client.updateRun(serviceToken, runId, {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        projectId: targetProjectId as any,
        currentPhase: 'attaching_existing_project',
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await mutator.attachExistingProject(targetProjectId as any);
      baseStateCount = parseMutatorBody(mutator).states.length;
      await client.appendTurn(serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase: 'project_attached', projectId: targetProjectId, existingStates: baseStateCount }),
      });
    } else {
      const name = deriveProjectName(captured.title, capture);
      const sourceRef = capture.url ?? capture.sourceUrl;
      const projectId = await mutator.init({
        name,
        goal: sourceRef ? `Traced from ${sourceRef}` : 'Traced from a pasted page',
        description: describeCapture(capture, captured.mode),
      });
      await client.updateRun(serviceToken, runId, {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        projectId: projectId as any,
        currentPhase: 'project_minted',
      });
      await client.appendTurn(serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase: 'project_minted', projectId }),
      });
    }
  } catch (err) {
    mutator.destroy();
    await fail(client, serviceToken, runId, turnIndex,
      run.destination.kind === 'existing-project' ? 'project_attach_failed' : 'project_mint_failed',
      `${run.destination.kind === 'existing-project' ? 'Failed to attach to existing project' : 'Failed to mint project'}: ${String(err)}`);
    return;
  }

  // -- Run the agent ----------------------------------------------------------
  await client.updateRun(serviceToken, runId, { status: 'building', currentPhase: 'agent_running' });
  await client.appendTurn(serviceToken, runId, {
    turnIndex: turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({ phase: 'agent_running', scopeSize: parsedDs?.scope.length ?? 0 }),
  });

  // Feed the screenshot to the model only when it's within Anthropic's size cap.
  const userImages =
    captured.screenshot && captured.screenshot.base64.length <= MAX_MODEL_IMAGE_BASE64
      ? [{ mediaType: captured.screenshot.mediaType, dataBase64: captured.screenshot.base64 }]
      : undefined;

  const systemPrompt = buildTracePrompt({
    framework: run.framework,
    parsedDs,
    captureMode: captured.mode,
    hasScreenshot: !!userImages,
    note: capture.note,
    digest: captured.digest,
  });
  const userMessage =
    'Rebuild the captured page (in the system prompt) as a Statecraft frame using the design system. Commit the state via commit_state.';

  // The agent loop still exposes file tools; Trace has no repo, so point them
  // at an empty scratch dir (list/read/grep return nothing — the prompt tells
  // the agent everything is in the digest).
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-'));
  // The frames before the agent runs, to tell whether it built anything.
  const statesBefore = JSON.stringify(parseMutatorBody(mutator).states);

  try {
    const result = await runAgent({
      anthropicApiKey: runApiKey,
      mode: 'extract',
      systemPrompt,
      userMessage,
      userImages,
      source: new LocalFsSource(repoRoot),
      client,
      serviceToken,
      runId,
      turnIndex,
      mutator,
      parsedDs: parsedDs ?? undefined,
    });
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: result.cancelled ? 'cancelled' : 'agent_complete',
        iterations: result.iterations,
        stopReason: result.stopReason,
        usage: result.usage,
        cancelled: result.cancelled,
      }),
    });

    // Post-flight render check + one auto-refine pass (React bundles only).
    if (!result.cancelled && parsedDs?.bundleJsUrl) {
      await renderCheckAndMaybeRefine({
        client, serviceToken, runId, turnIndex, parsedDs, mutator,
        anthropicApiKey: runApiKey, byoKey: runByoKey, framework: run.framework,
      });
    }

    const outcome = traceOutcome({
      cancelled: result.cancelled,
      statesBefore,
      statesAfter: JSON.stringify(parseMutatorBody(mutator).states),
      agentSummary: result.summary,
    });
    if (outcome.kind === 'failed') {
      log.info('trace run built nothing', { runId: run._id, iterations: result.iterations });
      await fail(client, serviceToken, runId, turnIndex, outcome.phase, outcome.message);
      return;
    }
    await client.updateRun(serviceToken, runId, { status: 'idle', currentPhase: outcome.phase });
    log.info('trace run idle', { runId: run._id, iterations: result.iterations, cancelled: result.cancelled });
  } catch (err) {
    log.errorWithCause('trace agent loop error', err, { runId: run._id });
    await fail(client, serviceToken, runId, turnIndex, 'agent_error', `Agent loop failed: ${String(err)}`);
  } finally {
    await mutator.flushBody();
    mutator.destroy();
    await fs.rm(repoRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

// -- Refinement path ----------------------------------------------------------

async function processRefinement(
  base: ConvexClientWrapper,
  client: ConvexClientWrapper,
  serviceToken: string,
  run: ClaimedTraceRun,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  parsedDs: ParsedDs | null,
  runApiKey: string,
): Promise<void> {
  const projectId = run.projectId!;
  let refinementText: string;
  try {
    const turns = await client.listTurnsForRun(serviceToken, runId);
    const lastUser = [...turns].reverse().find((t) => t.role === 'user' && t.kind === 'message');
    if (!lastUser) {
      await fail(client, serviceToken, runId, turnIndex, 'refinement_prompt_missing', 'No user prompt found for refinement.');
      return;
    }
    refinementText = lastUser.content;
  } catch (err) {
    await fail(client, serviceToken, runId, turnIndex, 'refinement_prompt_fetch_failed', `Failed to fetch turns: ${String(err)}`);
    return;
  }

  const mutator = new ProjectMutator(client, serviceToken, runId, runSurfaceMutatorApi(base.api.traceRuns));
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await mutator.attachExistingProject(projectId as any);
  } catch (err) {
    mutator.destroy();
    await fail(client, serviceToken, runId, turnIndex, 'refinement_hydrate_failed', `Failed to hydrate project: ${String(err)}`);
    return;
  }

  const current = parseMutatorBody(mutator);
  await client.updateRun(serviceToken, runId, { status: 'building', currentPhase: 'agent_running' });
  await client.appendTurn(serviceToken, runId, {
    turnIndex: turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({ phase: 'agent_running', mode: 'refinement', existingStates: current.states.length }),
  });

  const systemPrompt = buildTraceRefinementPrompt({
    framework: run.framework,
    parsedDs,
    currentProject: {
      states: current.states.map((s) => ({ id: s.id, name: s.name, jsx: s.code })),
      transitions: current.transitions,
    },
    refinementText,
  });
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-'));
  try {
    const result = await runAgent({
      anthropicApiKey: runApiKey,
      mode: 'extract',
      systemPrompt,
      userMessage: "Apply the user's refinement to the frame. Only do what was asked.",
      source: new LocalFsSource(repoRoot),
      client,
      serviceToken,
      runId,
      turnIndex,
      mutator,
      baseStateCount: current.states.length,
      parsedDs: parsedDs ?? undefined,
      isRefinement: true,
    });
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: result.cancelled ? 'cancelled' : 'agent_complete',
        mode: 'refinement',
        iterations: result.iterations,
        usage: result.usage,
        cancelled: result.cancelled,
      }),
    });
    await client.updateRun(serviceToken, runId, {
      status: 'idle',
      currentPhase: result.cancelled ? 'refinement_cancelled' : 'agent_complete',
    });
  } catch (err) {
    log.error('trace refinement error', { runId: run._id, error: String(err) });
    await fail(client, serviceToken, runId, turnIndex, 'refinement_agent_error', `Refinement agent failed: ${String(err)}`);
  } finally {
    await mutator.flushBody();
    mutator.destroy();
    await fs.rm(repoRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

// -- Render check (one auto-refine pass) --------------------------------------

async function renderCheckAndMaybeRefine(args: {
  client: ConvexClientWrapper;
  serviceToken: string;
  runId: Id<'runs'>;
  turnIndex: { next: number };
  parsedDs: ParsedDs;
  mutator: ProjectMutator;
  anthropicApiKey: string;
  byoKey: boolean;
  framework: 'react' | 'vue';
}): Promise<void> {
  const project = parseMutatorBody(args.mutator);
  if (project.states.length === 0) return;
  const states = project.states.map((s) => ({ stateId: s.id, name: s.name, jsx: s.code }));

  await args.client.appendTurn(args.serviceToken, args.runId, {
    turnIndex: args.turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({ phase: 'render_check', stateCount: states.length }),
  });

  let render;
  try {
    render = await renderStates({ parsedDs: args.parsedDs, states });
  } catch (err) {
    log.error('trace render check threw', { runId: String(args.runId), error: String(err) });
    return;
  }
  await args.client.appendTurn(args.serviceToken, args.runId, {
    turnIndex: args.turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({
      phase: 'render_check_result',
      ok: render.ok,
      skipped: render.skipped ?? null,
      failedCount: render.results.filter((r) => !r.ok).length,
      failed: render.results.filter((r) => !r.ok).map((r) => ({ name: r.name, category: r.error?.category, message: r.error?.message })),
    }),
  });
  if (render.ok) return;

  const refinementText = buildAutoRefinementText(render.results);
  const systemPrompt = buildTraceRefinementPrompt({
    framework: args.framework,
    parsedDs: args.parsedDs,
    currentProject: {
      states: project.states.map((s) => ({ id: s.id, name: s.name, jsx: s.code })),
      transitions: project.transitions,
    },
    refinementText,
  });
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-'));
  try {
    await runAgent({
      anthropicApiKey: args.anthropicApiKey,
      mode: 'extract',
      systemPrompt,
      userMessage: 'Some states failed the render check. Apply the fixes in the refinement text.',
      source: new LocalFsSource(repoRoot),
      client: args.client,
      serviceToken: args.serviceToken,
      runId: args.runId,
      turnIndex: args.turnIndex,
      mutator: args.mutator,
      baseStateCount: project.states.length,
      parsedDs: args.parsedDs,
      isRefinement: true,
    });
  } catch (err) {
    log.error('trace auto-refine failed', { runId: String(args.runId), error: String(err) });
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

function buildAutoRefinementText(results: StateRenderResult[]): string {
  const failed = results.filter((r) => !r.ok);
  const lines = [
    `The render check failed on ${failed.length} state${failed.length === 1 ? '' : 's'}. Fix each by re-committing corrected markup (delete the old state id and commit a new one). Do not add unrelated states.`,
    '',
  ];
  for (const f of failed) {
    lines.push(`### State \`${f.name}\` (id: \`${f.stateId}\`)`);
    if (f.error?.category) lines.push(`Category: \`${f.error.category}\``);
    if (f.error?.message) lines.push(`Error: ${f.error.message}`);
    lines.push('');
  }
  return lines.join('\n');
}

// -- helpers ------------------------------------------------------------------

function parseMutatorBody(mutator: ProjectMutator): {
  states: Array<{ id: string; name: string; code: string }>;
  transitions: Array<{ id: string; fromStateId: string; toStateId: string; label: string }>;
} {
  try {
    return JSON.parse(mutator.bodyJson());
  } catch {
    return { states: [], transitions: [] };
  }
}

function deriveProjectName(title: string | undefined, capture: ClaimedTraceRun['capture']): string {
  if (title && title.trim()) return title.trim().slice(0, 80);
  const ref = capture.url ?? capture.sourceUrl;
  if (ref) {
    try {
      return `Traced: ${new URL(ref).hostname}`;
    } catch {
      /* fall through */
    }
  }
  return 'Traced page';
}

function describeCapture(capture: ClaimedTraceRun['capture'], mode: string): string {
  const when = new Date().toISOString().slice(0, 10);
  const ref = capture.url ?? capture.sourceUrl;
  if (ref) {
    return `Traced from ${ref} (${mode}) on ${when}.`;
  }
  return `Traced from pasted HTML on ${when}.`;
}


async function fail(
  client: ConvexClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  phase: string,
  message: string,
): Promise<void> {
  await recordFailure({
    label: 'trace',
    runId: String(runId),
    phase,
    writeStatus: () =>
      client.updateRun(serviceToken, runId, {
        status: 'failed',
        currentPhase: phase,
        lastError: message,
      }),
    writeTranscript: () =>
      client.appendTurn(serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: message,
      }),
  });
}
