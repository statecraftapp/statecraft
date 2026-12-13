// Import-from-Figma processor. Two phases keyed off the claimed run's status:
//
//   surveying → fetch the file, enumerate its frames (+ thumbnails), write
//               run.frames, land in awaiting_pick.
//   building  → for each picked frame: fetch its full node subtree and
//               rendered PNG, normalize, run the per-frame agent to recreate
//               it as a state (pinned at the frame's coordinates), then idle.
//
// The project is minted by `figmaImports.markFramesPicked` (user-authed)
// before the build phase claims, so the build phase only seeds and appends.
// Figma file content is untrusted; the agent prompts wrap it via
// `wrapUntrusted`.

import { createAnthropic } from '../anthropicClient.js';
import { convexBridgeChannel, findLocalAgentHandoff } from '../localAgentBridge.js';
import type { ConvexClientWrapper, ClaimedFigmaRun } from '../convexClient.js';
import { log } from '../log.js';
import { parseDs } from '../yamlScope.js';
import {
  fetchFile,
  fetchNodes,
  fetchImages,
  classifyFigmaError,
  type FigmaAuth,
} from '../outbound/figmaApi.js';
import { enumerateFrames, normalizeNode } from './normalizeNode.js';
import { buildFigmaSystemPrompt } from './prompts.js';
import { runFigmaFrameAgent } from './figmaAgent.js';
import { FigmaProjectMutator } from './figmaMutator.js';
import { makeFigmaTurnWriter, resumeTurnIndex, type FigmaTurnWriter } from './turns.js';
import { recordFailure } from '../failRun.js';

// Cap the number of frames enumerated / built in one run so a giant file
// can't blow the picker or spawn hundreds of agent calls. Logged when hit.
const MAX_FRAMES_ENUMERATED = 200;
const MAX_FRAMES_BUILT = 60;

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 40) || 'frame'
  );
}

async function fail(
  client: ConvexClientWrapper,
  serviceToken: string,
  runId: ClaimedFigmaRun['_id'],
  phase: string,
  message: string,
  turns?: FigmaTurnWriter,
): Promise<void> {
  log.error('figma import failed', { runId, phase, message });
  // Land the failure in the transcript too, so the Activity section ends with
  // what happened rather than trailing off. One write here covers every
  // fail() call site.
  if (turns) await turns.phase(phase, message);
  await recordFailure({
    label: 'figma',
    runId,
    phase,
    writeStatus: async () => {
      await client.raw.mutation(client.api.figmaImports.update, {
        serviceToken,
        runId,
        patch: { status: 'failed', currentPhase: phase, lastError: message },
      });
    },
  });
}

// Resolve the run-owner's Figma access token (refreshing on expiry).
async function resolveFigmaToken(
  client: ConvexClientWrapper,
  serviceToken: string,
  runId: ClaimedFigmaRun['_id'],
): Promise<FigmaAuth | null> {
  const res = (await client.raw.action(client.api.figma.getFigmaTokenForRun, {
    serviceToken,
    runId,
  })) as { token: string | null; kind?: 'oauth' | 'pat'; requiresReconnect: boolean };
  return res.token ? { token: res.token, kind: res.kind ?? 'oauth' } : null;
}

export async function processFigmaRun(
  client: ConvexClientWrapper,
  serviceToken: string,
  anthropicApiKey: string,
  _workerName: string,
  run: ClaimedFigmaRun,
): Promise<void> {
  const isBuild = !!run.projectId;
  log.info('claimed figma run', { runId: run._id, status: run.status, phase: isBuild ? 'build' : 'survey' });

  // Resume the transcript's numbering: survey and build are separate
  // invocations of the same run, so the build phase must continue where the
  // survey left off rather than restarting at 0. See turns.ts.
  const turns = makeFigmaTurnWriter(
    client,
    serviceToken,
    run._id,
    await resumeTurnIndex(client, serviceToken, run._id),
  );
  await turns.phase('worker_claimed', isBuild ? 'building picked frames' : 'reading the file');

  const token = await resolveFigmaToken(client, serviceToken, run._id);
  if (!token) {
    await fail(
      client,
      serviceToken,
      run._id,
      'figma_not_connected',
      'No connected Figma account for this run’s owner (or the connection was revoked). Reconnect Figma and retry.',
      turns,
    );
    return;
  }

  // BYO Anthropic key override is not wired for Figma import yet, so the build
  // phase uses the worker's own key. `agentKeys.getKeyOverrideForRun` takes any
  // run id, so wiring it is a call here.
  if (isBuild) {
    await buildPhase(client, serviceToken, anthropicApiKey, token, run, turns);
  } else {
    await surveyPhase(client, serviceToken, token, run, turns);
  }
}

// -- Survey: enumerate frames --------------------------------------------------
async function surveyPhase(
  client: ConvexClientWrapper,
  serviceToken: string,
  token: FigmaAuth,
  run: ClaimedFigmaRun,
  turns: FigmaTurnWriter,
): Promise<void> {
  try {
    await client.raw.mutation(client.api.figmaImports.update, {
      serviceToken,
      runId: run._id,
      patch: { currentPhase: 'fetching_file' },
    });
    await turns.phase('fetching_file', run.figmaNodeId ? 'selection' : 'whole file');

    // Enumerate cheaply: whole-file at depth 1 (pages + immediate frames), or a
    // node-scoped subtree at depth 2 when the URL carried a node-id.
    // Two distinct names, both feeding the minted project's name (see
    // `deriveFigmaProjectName` in convex/figmaImports.ts): the file's name,
    // and, when the URL was scoped to one, the name of the page/section it
    // points at. The scoped branch used to reassign neither, so every "Copy
    // link to selection" import (which always carries a node-id) was named
    // after a placeholder.
    let fileName = '';
    let scopeName = '';
    let frames;
    if (run.figmaNodeId) {
      // The /nodes envelope carries the file name too, so this costs no extra
      // request.
      const res = await fetchNodes(run.figmaFileKey, [run.figmaNodeId], token, { depth: 2 });
      const root = res.nodes[run.figmaNodeId];
      if (!root) {
        await fail(client, serviceToken, run._id, 'node_not_found', 'The Figma node in the URL was not found.', turns);
        return;
      }
      fileName = res.fileName;
      scopeName = (root.name ?? '').trim();
      frames = enumerateFrames(root);
    } else {
      // depth=2 returns pages and their top-level frames (depth=1 is pages
      // only, per Figma's REST semantics), exactly what gets enumerated.
      const file = await fetchFile(run.figmaFileKey, token, { depth: 2 });
      fileName = file.name;
      frames = enumerateFrames(file.document);
    }

    if (frames.length === 0) {
      await fail(
        client,
        serviceToken,
        run._id,
        'no_frames',
        'No frames found in that Figma file/selection. Point at a page or file that contains top-level frames.',
        turns,
      );
      return;
    }

    let capped = frames;
    if (frames.length > MAX_FRAMES_ENUMERATED) {
      log.info('figma frames capped', { runId: run._id, total: frames.length, cap: MAX_FRAMES_ENUMERATED });
      capped = frames.slice(0, MAX_FRAMES_ENUMERATED);
    }
    // Say so when the cap bit, rather than reporting a smaller total as if it
    // were the whole file.
    await turns.phase(
      'frames_enumerated',
      capped.length < frames.length
        ? `${capped.length} of ${frames.length} frames (capped at ${MAX_FRAMES_ENUMERATED})`
        : `${capped.length} ${capped.length === 1 ? 'frame' : 'frames'}`,
    );

    // Best-effort thumbnails (one batched /images call). Failure is
    // non-fatal; the picker just shows no preview.
    let thumbs: Record<string, string | null> = {};
    try {
      thumbs = await fetchImages(run.figmaFileKey, capped.map((f) => f.nodeId), token, { scale: 1 });
    } catch (err) {
      log.warn('figma thumbnail fetch failed (non-fatal)', { runId: run._id, error: String(err) });
    }

    await client.raw.mutation(client.api.figmaImports.update, {
      serviceToken,
      runId: run._id,
      patch: {
        status: 'awaiting_pick',
        currentPhase: 'awaiting_pick',
        // Send only what was actually learned; an empty string would defeat
        // the `|| 'Figma import'` fallbacks that read these back.
        ...(fileName ? { figmaFileName: fileName } : {}),
        ...(scopeName ? { figmaScopeName: scopeName } : {}),
        frames: capped.map((f) => ({
          nodeId: f.nodeId,
          name: f.name,
          type: f.type,
          box: f.box,
          thumbnailUrl: thumbs[f.nodeId] ?? undefined,
          picked: false,
        })),
      },
    });
    await turns.phase('awaiting_pick', 'waiting for you to choose');
    log.info('figma survey complete', { runId: run._id, frames: capped.length });
  } catch (err) {
    const { message } = classifyFigmaError(err);
    await fail(client, serviceToken, run._id, 'survey_failed', message, turns);
  }
}

// -- Build: recreate picked frames --------------------------------------------
async function buildPhase(
  client: ConvexClientWrapper,
  serviceToken: string,
  anthropicKey: string,
  token: FigmaAuth,
  run: ClaimedFigmaRun,
  turns: FigmaTurnWriter,
): Promise<void> {
  const projectId = run.projectId!;
  const picked = run.frames.filter((f) => f.picked);
  if (picked.length === 0) {
    // Nothing to build, so land idle and leave the (empty) project usable.
    await turns.phase('no_frames_picked');
    await client.raw.mutation(client.api.figmaImports.update, {
      serviceToken,
      runId: run._id,
      patch: { status: 'idle', currentPhase: 'no_frames_picked' },
    });
    return;
  }

  let build = picked;
  if (picked.length > MAX_FRAMES_BUILT) {
    log.info('figma build frames capped', { runId: run._id, picked: picked.length, cap: MAX_FRAMES_BUILT });
    build = picked.slice(0, MAX_FRAMES_BUILT);
  }

  // Design system → parsed scope for validation + prompt.
  let parsedDs = null;
  try {
    const ds = await client.raw.query(client.api.figmaImports.getDsForRun, {
      serviceToken,
      runId: run._id,
    });
    parsedDs = parseDs(ds);
  } catch (err) {
    log.warn('figma getDsForRun failed; falling back to plain HTML', { runId: run._id, error: String(err) });
  }

  // Min-origin normalization so the imported cluster starts near (0,0) on the
  // canvas instead of at Figma's (possibly huge/negative) absolute coordinates.
  const minX = Math.min(...build.map((f) => f.box.x));
  const minY = Math.min(...build.map((f) => f.box.y));

  const mutator = new FigmaProjectMutator(client, serviceToken, run._id, projectId);
  // The user's coding agent builds the frames when the run was handed to it.
  // The Figma fetches and canvas writes stay here. See localAgentBridge.ts.
  const localAgent = (await findLocalAgentHandoff(client, serviceToken, run._id))
    ? convexBridgeChannel(client, serviceToken, run._id)
    : null;
  const anthropic = localAgent ? null : createAnthropic(anthropicKey);
  const systemPrompt = buildFigmaSystemPrompt({
    // File, plus the page/section when the URL was scoped to one: the model
    // should be told what it's actually looking at.
    fileLabel:
      [run.figmaFileName, run.figmaScopeName].filter(Boolean).join(' → ') || run.figmaFileKey,
    framework: run.framework,
    parsedDs,
  });
  try {
    await mutator.seed();
    await client.raw.mutation(client.api.figmaImports.update, {
      serviceToken,
      runId: run._id,
      patch: { currentPhase: 'preparing_build' },
    });
    await turns.phase(
      'preparing_build',
      build.length < picked.length
        ? `${build.length} of ${picked.length} picked frames (capped at ${MAX_FRAMES_BUILT})`
        : `${build.length} ${build.length === 1 ? 'frame' : 'frames'}`,
    );

    // Fetch full node subtrees + rendered PNGs for the picked frames in two
    // batched calls, then build each frame sequentially into the one project.
    const ids = build.map((f) => f.nodeId);
    const [{ nodes }, images] = await Promise.all([
      fetchNodes(run.figmaFileKey, ids, token),
      fetchImages(run.figmaFileKey, ids, token, { scale: 2 }).catch((err) => {
        log.warn('figma build image fetch failed (non-fatal)', { runId: run._id, error: String(err) });
        return {} as Record<string, string | null>;
      }),
    ]);

    let order = 0;
    let built = 0;
    let cancelled = false;
    // `idx` counts frames attempted (for progress the user reads); `order`
    // counts frames placed (canvas z-order, so a skipped frame must not leave
    // a hole). They diverge the moment a node goes missing at build time.
    for (const [idx, frame] of build.entries()) {
      // Cancel check between frames.
      const status = await client.raw.query(client.api.figmaImports.getRunStatus, {
        serviceToken,
        runId: run._id,
      });
      if (status?.status === 'cancel_requested') {
        log.info('figma build cancelled', { runId: run._id, built });
        await turns.phase('cancelled', `${built} of ${build.length} frames built`);
        cancelled = true;
        break;
      }
      const raw = nodes[frame.nodeId];
      if (!raw) {
        log.warn('figma node missing at build time', { runId: run._id, nodeId: frame.nodeId });
        await turns.phase('frame_skipped', `${frame.name || 'Frame'} — not returned by Figma`);
        continue;
      }

      // Move the ribbon and the transcript. `currentPhase` used to be set once
      // to `agent_running` before the loop and never touched again, so a
      // 60-frame build showed one frozen string for its whole duration.
      // `slug:detail`: see src/components/figmaImport/figmaPhases.ts.
      const position = `${idx + 1} of ${build.length}`;
      await client.raw.mutation(client.api.figmaImports.update, {
        serviceToken,
        runId: run._id,
        patch: { currentPhase: `building_frame:${position}` },
      });
      await turns.phase('frame_started', `${position} · ${frame.name || 'Frame'}`);

      const normalized = normalizeNode(raw);
      const result = await runFigmaFrameAgent({
        anthropic,
        localAgent,
        systemPrompt,
        frame: normalized,
        imageUrl: images[frame.nodeId] ?? null,
        target: {
          stateId: `s-${slugify(frame.name)}-${order}`,
          name: frame.name || `Frame ${order + 1}`,
          x: Math.round(frame.box.x - minX),
          y: Math.round(frame.box.y - minY),
          width: Math.max(1, Math.round(frame.box.w)),
          height: Math.max(1, Math.round(frame.box.h)),
          order,
        },
        parsedDs,
        mutator,
        figmaCtx: { fileKey: run.figmaFileKey, token },
        client,
        serviceToken,
        runId: run._id,
        turns,
      });
      if (result.committed) built++;
      await turns.phase(
        result.committed ? 'frame_committed' : 'frame_skipped',
        frame.name || 'Frame',
      );
      if (result.cancelled) {
        await turns.phase('cancelled', `${built} of ${build.length} frames built`);
        cancelled = true;
        break;
      }
      order++;
    }

    await mutator.flushBody();
    if (!cancelled) await turns.phase('done', `${built} of ${build.length} frames built`);
    // A cancelled run keeps phase `cancelled`, so every page reads it as
    // cancelled rather than ready (`runWasCancelled`).
    await client.raw.mutation(client.api.figmaImports.update, {
      serviceToken,
      runId: run._id,
      patch: { status: 'idle', currentPhase: cancelled ? 'cancelled' : 'done' },
    });
    log.info('figma build complete', { runId: run._id, built, requested: build.length });
  } catch (err) {
    const { message } = classifyFigmaError(err);
    await fail(client, serviceToken, run._id, 'build_failed', message, turns);
  } finally {
    mutator.destroy();
  }
}
