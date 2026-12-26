// Dedicated Anthropic streaming loop for the PR-review survey phase. Mirrors
// the structure of `services/journey-worker/src/agentLoop.ts` but is fully
// standalone. It doesn't share the journey-import `BackendClientWrapper`
// methods that are runId-typed (journey import). The tradeoff is some
// code duplication of the streaming-event handling; the win is zero risk
// of regression in the journey-import path.
//
// Tools surfaced to the agent:
//   - list_files(pattern)   — glob the cloned repo
//   - read_file(path)       — read a file (12K-char cap)
//   - read_diff(path?)      — return the unified diff (filtered by path)
//   - propose_affected_journey(slug, name, summary, keyFiles, estStateCount)
//
// The loop terminates when the model stops requesting tools (end_turn or
// equivalent stop reason).
//
// Cancel handling: same as journey agent loop. At each turn boundary we
// check the run's status via `prReviewRuns.getRunStatus` and exit cleanly
// if it flipped to `cancel_requested`.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { existingFileInside } from '../pathInside.js';
import { createAnthropic } from '../anthropicClient.js';
import type { BackendClientWrapper } from '../backendClient.js';
import { log } from '../log.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { parseDiffFiles, type ParsedDiffFile } from './prApi.js';
import { isSafeKeyFile } from '../untrusted.js';
import { applyConversationCacheBreakpoints } from '../cacheBreakpoints.js';
import { addTurnUsage, emptyUsage, mergeTurnUsage } from '../streamUsage.js';
import { pollStatusSafely } from '../pollStatusSafely.js';
import { backendBridgeChannel, findLocalAgentHandoff, runTaskWithLocalAgent } from '../localAgentBridge.js';
import { ANTHROPIC_MODEL, resolveWorkerAnthropicModel } from '../model.js';

const MAX_TOKENS = 32_000;
const MAX_ITERATIONS = 60;
const MAX_LIST_RESULTS = 200;
const MAX_FILE_CHARS = 12_000;
// Hard cap on the number of journeys the survey agent may propose. The
// prompt already says "1–3 typical"; this enforces the upper bound so a
// pathological survey can't fan out 50 render runs. After the cap, the
// `propose_affected_journey` tool refuses further proposals and tells the
// model to stop.
const MAX_PROPOSED_JOURNEYS = 10;
const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.turbo', '.cache',
  '.pnpm-store', '.yarn', 'coverage', '.vercel', 'out', '_site',
]);

export interface AffectedJourney {
  slug: string;
  name: string;
  summary: string;
  keyFiles: string[];
  estStateCount: number;
}

export interface PrSurveyResult {
  iterations: number;
  // `'cancelled'`: user-initiated stop (row status === 'cancel_requested').
  // `'superseded'`: row's attemptId no longer matches the captured one, and a
  // newer push to the same PR has re-claimed the row, and this worker is
  // now stale. Either way, the caller should not proceed to render.
  stopReason: string | null;
  cancelled: boolean;
  superseded: boolean;
  journeys: AffectedJourney[];
  // Model + token usage so the caller can record an agentUsageEvent. The
  // survey accumulates real Anthropic spend even when it ends superseded.
  model: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  };
}

export async function runPrSurvey(opts: {
  anthropicApiKey: import('../runKey.js').RunLlmConfig | string;
  systemPrompt: string;
  userMessage: string;
  repoRoot: string;
  diffText: string;
  client: BackendClientWrapper;
  serviceToken: string;
  runId: Id<'runs'>;
  // AttemptId captured at claim time. Passed to every write-side mutation
  // and compared against the row's current value at each turn boundary so a
  // newer push can preempt this worker without races.
  attemptId: string;
  turnIndex: { next: number };
}): Promise<PrSurveyResult> {
  const parsedDiff = parseDiffFiles(opts.diffText);
  const journeys: AffectedJourney[] = [];
  const usedSlugs = new Set<string>();

  const tools = buildTools({
    repoRoot: opts.repoRoot,
    parsedDiff,
    fullDiff: opts.diffText,
    journeys,
    usedSlugs,
    appendTurn: async (turn) => {
      await opts.client.appendPrReviewTurn(opts.serviceToken, opts.runId, opts.attemptId, turn);
    },
    turnIndex: opts.turnIndex,
  });

  // The user's coding agent carries out the survey when the run was handed to
  // it. Same prompt, same tools. See localAgentBridge.ts.
  if (await findLocalAgentHandoff(opts.client, opts.serviceToken, opts.runId)) {
    let superseded = false;
    const done = await runTaskWithLocalAgent({
      channel: backendBridgeChannel(opts.client, opts.serviceToken, opts.runId),
      title: 'Find the journeys this change affects',
      systemPrompt: opts.systemPrompt,
      userMessage: opts.userMessage,
      tools: tools.map((t) => ({ ...t, jsonSchema: t.inputSchema })),
      isCancelled: async () => {
        const s = await pollStatusSafely('prReview:local-agent', opts.runId, () =>
          opts.client.getPrReviewRunStatus(opts.serviceToken, opts.runId),
        );
        superseded = !!s && s.attemptId !== null && s.attemptId !== opts.attemptId;
        return s?.status === 'cancel_requested' || superseded;
      },
      appendTurn: async (role, content) => {
        await opts.client.appendPrReviewTurn(opts.serviceToken, opts.runId, opts.attemptId, {
          turnIndex: opts.turnIndex.next++,
          role,
          kind: 'message',
          content,
        });
      },
      logLabel: String(opts.runId),
    });
    return {
      iterations: done.iterations,
      stopReason: superseded ? 'superseded' : done.cancelled ? 'cancelled' : 'end_turn',
      cancelled: done.cancelled && !superseded,
      superseded,
      journeys,
      model: ANTHROPIC_MODEL,
      usage: emptyUsage(),
    };
  }

  const model = await resolveWorkerAnthropicModel(opts.anthropicApiKey);
  const anthropic = createAnthropic(opts.anthropicApiKey);

  // Cache markers on the last tool + the system prompt, plus rolling markers on
  // the conversation itself (see cacheBreakpoints.ts). 5m is enough here: the
  // survey tools are read-only file I/O over an already-cloned worktree, so
  // turn cadence stays sub-minute and each read refreshes the TTL.
  const CACHE_TTL = '5m' as const;
  const apiTools = tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    ...(i === tools.length - 1
      ? { cache_control: { type: 'ephemeral' as const, ttl: CACHE_TTL } }
      : {}),
  }));
  const toolsByName = new Map(tools.map((t) => [t.name, t] as const));

  // Block form (not a bare string) so the seed turn can carry a cache marker.
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
    { role: 'user', content: [{ type: 'text', text: opts.userMessage }] },
  ];

  let iterations = 0;
  let stopReason: string | null = null;
  let cancelled = false;
  let superseded = false;
  const totalUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  while (iterations < MAX_ITERATIONS) {
    // Pre-turn check: skip the model call if the user cancelled the run or a
    // newer push has bumped the row's attemptId (in which case this worker
    // is stale and any further work is wasted Anthropic spend).
    const statusBefore = await pollStatusSafely('prReview:pre-turn', opts.runId, () =>
      opts.client.getPrReviewRunStatus(opts.serviceToken, opts.runId),
    );
    if (statusBefore?.status === 'cancel_requested') {
      cancelled = true;
      stopReason = 'cancelled';
      break;
    }
    if (
      statusBefore &&
      statusBefore.attemptId !== null &&
      statusBefore.attemptId !== opts.attemptId
    ) {
      superseded = true;
      stopReason = 'superseded';
      log.info('pr-review survey: row superseded, exiting', {
        runId: opts.runId,
        captured: opts.attemptId,
        current: statusBefore.attemptId,
      });
      break;
    }

    iterations++;

    let currentTextBuffer = '';
    let currentThinkingBuffer = '';
    let currentThinkingSignature = '';
    let currentToolUseName: string | null = null;
    let currentToolUseId: string | null = null;
    let currentToolUseJson = '';
    let currentToolUseExtraContent: Record<string, unknown> | undefined;
    let currentBlockType: 'text' | 'thinking' | 'tool_use' | null = null;
    const finishedBlocks: Array<
      | { type: 'text'; text: string }
      | { type: 'thinking'; thinking: string; signature: string }
      | {
          type: 'tool_use';
          id: string;
          name: string;
          input: unknown;
          extra_content?: Record<string, unknown>;
        }
    > = [];

    const flushTextOrThinking = async () => {
      if (currentBlockType === 'text' && currentTextBuffer.trim()) {
        finishedBlocks.push({ type: 'text', text: currentTextBuffer });
        await opts.client.appendPrReviewTurn(opts.serviceToken, opts.runId, opts.attemptId, {
          turnIndex: opts.turnIndex.next++,
          role: 'assistant',
          kind: 'message',
          content: currentTextBuffer,
        });
      } else if (currentBlockType === 'thinking') {
        // Preserve thinking blocks (including empty-text ones with only a
        // signature) so the API's signature-required check on re-send passes.
        if (currentThinkingSignature || currentThinkingBuffer.trim()) {
          finishedBlocks.push({
            type: 'thinking',
            thinking: currentThinkingBuffer,
            signature: currentThinkingSignature,
          });
        }
        if (currentThinkingBuffer.trim()) {
          await opts.client.appendPrReviewTurn(opts.serviceToken, opts.runId, opts.attemptId, {
            turnIndex: opts.turnIndex.next++,
            role: 'assistant',
            kind: 'message',
            content: `[thinking] ${currentThinkingBuffer}`,
          });
        }
      }
      currentTextBuffer = '';
      currentThinkingBuffer = '';
      currentThinkingSignature = '';
    };

    applyConversationCacheBreakpoints(messages, CACHE_TTL);
    const turnUsage = emptyUsage();

    const stream = (await anthropic.beta.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      thinking: { type: 'adaptive', display: 'summarized' },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      output_config: { effort: 'medium' } as any,
      system: [
        {
          type: 'text',
          text: opts.systemPrompt,
          cache_control: { type: 'ephemeral', ttl: CACHE_TTL },
        },
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tools: apiTools as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: messages as any,
      stream: true,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    })) as unknown as AsyncIterable<any>;

    for await (const event of stream) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ev: any = event;
      if (ev.type === 'message_start') {
        mergeTurnUsage(turnUsage, ev.message?.usage);
      } else if (ev.type === 'content_block_start') {
        await flushTextOrThinking();
        const block = ev.content_block;
        if (block?.type === 'text') {
          currentBlockType = 'text';
        } else if (block?.type === 'thinking') {
          currentBlockType = 'thinking';
        } else if (block?.type === 'tool_use') {
          currentBlockType = 'tool_use';
          currentToolUseName = block.name;
          currentToolUseId = block.id;
          currentToolUseJson = '';
          currentToolUseExtraContent =
            block.extra_content && typeof block.extra_content === 'object'
              ? block.extra_content
              : undefined;
        }
      } else if (ev.type === 'content_block_delta') {
        const d = ev.delta;
        if (d?.type === 'text_delta') currentTextBuffer += d.text;
        else if (d?.type === 'thinking_delta') currentThinkingBuffer += d.thinking;
        else if (d?.type === 'signature_delta') currentThinkingSignature += d.signature;
        else if (d?.type === 'input_json_delta') {
          currentToolUseJson += d.partial_json;
        }
      } else if (ev.type === 'content_block_stop') {
        if (currentBlockType === 'tool_use' && currentToolUseId && currentToolUseName) {
          let parsedInput: unknown = {};
          try {
            parsedInput = currentToolUseJson ? JSON.parse(currentToolUseJson) : {};
          } catch (err) {
            log.error('pr-review tool input parse failed', {
              runId: opts.runId,
              toolName: currentToolUseName,
              error: String(err),
            });
          }
          finishedBlocks.push({
            type: 'tool_use',
            id: currentToolUseId,
            name: currentToolUseName,
            input: parsedInput,
            ...(currentToolUseExtraContent ? { extra_content: currentToolUseExtraContent } : {}),
          });
          currentToolUseName = null;
          currentToolUseId = null;
          currentToolUseJson = '';
          currentToolUseExtraContent = undefined;
        } else {
          await flushTextOrThinking();
        }
        currentBlockType = null;
      } else if (ev.type === 'message_delta') {
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        mergeTurnUsage(turnUsage, ev.usage);
      }
    }
    addTurnUsage(totalUsage, turnUsage);
    await flushTextOrThinking();

    messages.push({ role: 'assistant', content: finishedBlocks });

    const toolUses = finishedBlocks.filter((b) => b.type === 'tool_use') as Array<{
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
    }>;

    if (toolUses.length === 0) {
      log.info('pr survey agent loop ended', {
        runId: opts.runId,
        iterations,
        stopReason,
        proposedJourneys: journeys.length,
      });
      break;
    }

    const toolResultBlocks: Array<{
      type: 'tool_result';
      tool_use_id: string;
      content: string;
    }> = [];
    for (const tu of toolUses) {
      const tool = toolsByName.get(tu.name);
      if (!tool) {
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: `Unknown tool: ${tu.name}`,
        });
        continue;
      }
      try {
        const result = await tool.run(tu.input);
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: typeof result === 'string' ? result : JSON.stringify(result),
        });
      } catch (err) {
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    messages.push({ role: 'user', content: toolResultBlocks });

    // Post-turn check: same cancel / supersession pair as pre-turn.
    const statusAfter = await pollStatusSafely('prReview:post-turn', opts.runId, () =>
      opts.client.getPrReviewRunStatus(opts.serviceToken, opts.runId),
    );
    if (statusAfter?.status === 'cancel_requested') {
      cancelled = true;
      stopReason = 'cancelled';
      break;
    }
    if (
      statusAfter &&
      statusAfter.attemptId !== null &&
      statusAfter.attemptId !== opts.attemptId
    ) {
      superseded = true;
      stopReason = 'superseded';
      log.info('pr-review survey: row superseded mid-turn, exiting', {
        runId: opts.runId,
        captured: opts.attemptId,
        current: statusAfter.attemptId,
      });
      break;
    }
  }

  if (iterations >= MAX_ITERATIONS) {
    log.error('pr survey loop hit MAX_ITERATIONS', {
      runId: opts.runId,
      iterations,
    });
  }

  return {
    iterations,
    stopReason,
    cancelled,
    superseded,
    journeys,
    model,
    usage: totalUsage,
  };
}

// -- Tools ---------------------------------------------------------------------

interface PrSurveyTool {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
}

interface BuildToolsArgs {
  repoRoot: string;
  parsedDiff: ParsedDiffFile[];
  fullDiff: string;
  journeys: AffectedJourney[];
  usedSlugs: Set<string>;
  appendTurn: (turn: {
    turnIndex: number;
    role: 'user' | 'assistant' | 'system' | 'tool';
    kind: 'message' | 'tool_use' | 'tool_result' | 'phase';
    content: string;
  }) => Promise<void>;
  turnIndex: { next: number };
}

function buildTools(args: BuildToolsArgs): PrSurveyTool[] {
  const listFiles: PrSurveyTool = {
    name: 'list_files',
    description:
      "List files in the cloned repo matching a glob pattern (e.g. 'app/**/*.tsx', 'src/pages/**', 'package.json'). Returns up to 200 matches relative to repo root. Use this to orient yourself.",
    inputSchema: {
      type: 'object',
      properties: { pattern: { type: 'string' } },
      required: ['pattern'],
    },
    run: async (input: { pattern: string }) => {
      if (typeof input.pattern !== 'string') return 'pattern must be a string';
      const matches = await walkAndGlob(args.repoRoot, input.pattern);
      const truncated = matches.length > MAX_LIST_RESULTS;
      const head = matches.slice(0, MAX_LIST_RESULTS);
      return [
        `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${MAX_LIST_RESULTS})` : ''}:`,
        ...head,
      ].join('\n');
    },
  };

  const readFile: PrSurveyTool = {
    name: 'read_file',
    description:
      'Read a file from the repo. Path is relative to repo root. Truncated at 12,000 characters.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['path'],
    },
    run: async (input: { path: string; offset?: number }) => {
      if (typeof input.path !== 'string') return 'path must be a string';
      const offset = input.offset ?? 0;
      try {
        const abs = existingFileInside(args.repoRoot, input.path);
        const stat = await fs.stat(abs);
        if (!stat.isFile()) return `Not a file: ${input.path}`;
        const buf = await fs.readFile(abs, 'utf8');
        const slice = buf.slice(offset, offset + MAX_FILE_CHARS);
        const truncated = buf.length > offset + MAX_FILE_CHARS;
        return [
          `--- ${input.path} (${buf.length} chars${offset > 0 ? `, from ${offset}` : ''}${truncated ? `, truncated` : ''}) ---`,
          slice,
        ].join('\n');
      } catch (err) {
        return `Error reading ${input.path}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };

  const readDiff: PrSurveyTool = {
    name: 'read_diff',
    description:
      "Return the PR's unified diff. With no `path`, returns a compact list of every changed file with its added/removed line counts. With `path`, returns the full diff hunk for that file. Use the no-arg form first to see what changed, then drill into specific files.",
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
    },
    run: async (input: { path?: string }) => {
      if (!input.path) {
        if (args.parsedDiff.length === 0) {
          return 'No files changed in this PR.';
        }
        const lines = [
          `Changed files (${args.parsedDiff.length}):`,
          ...args.parsedDiff.map(
            (f) =>
              `  ${f.path} (+${f.added} -${f.removed})${f.oldPath ? ` (renamed from ${f.oldPath})` : ''}`,
          ),
        ];
        return lines.join('\n');
      }
      const target = input.path;
      const hit = args.parsedDiff.find(
        (f) => f.path === target || f.oldPath === target,
      );
      if (!hit) {
        return `No diff hunk for path "${target}". Use read_diff with no arguments to see all changed paths.`;
      }
      // Cap returned chunk size to avoid drowning context on huge files.
      const max = 8_000;
      const chunk = hit.rawChunk.length > max
        ? hit.rawChunk.slice(0, max) + `\n[... truncated, ${hit.rawChunk.length - max} more chars ...]`
        : hit.rawChunk;
      return chunk;
    },
  };

  const proposeAffectedJourney: PrSurveyTool = {
    name: 'propose_affected_journey',
    description:
      "Record a user journey you've identified as touched by this PR. Call once per journey. A journey is a coherent end-user flow (signup, checkout, settings update) — not every render state. Only propose journeys whose codepaths intersect at least one file in the diff. Provide a stable slug (kebab-case, e.g. 'checkout-flow') so re-runs on the next push can match this journey to the same project.",
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Stable kebab-case identifier for this journey' },
        name: { type: 'string', description: 'Human-readable journey name' },
        summary: { type: 'string', description: 'One-sentence description of what the user does' },
        keyFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Up to ~10 repo-relative paths central to this journey',
        },
        estStateCount: {
          type: 'integer',
          minimum: 1,
          description: 'Estimated number of UI states (idle, loading, success, error, etc.)',
        },
      },
      required: ['slug', 'name', 'summary', 'keyFiles', 'estStateCount'],
    },
    run: async (input: {
      slug: string;
      name: string;
      summary: string;
      keyFiles: string[];
      estStateCount: number;
    }) => {
      // Normalise slug and reject duplicates so re-runs don't double-spawn.
      const slug = input.slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
      if (!slug) {
        return JSON.stringify({ ok: false, error: 'slug must contain at least one alphanumeric character' });
      }
      if (args.usedSlugs.has(slug)) {
        return JSON.stringify({
          ok: false,
          error: `slug "${slug}" was already proposed. Use a more specific slug, or skip this journey if it's a duplicate.`,
        });
      }
      if (args.journeys.length >= MAX_PROPOSED_JOURNEYS) {
        log.info('pr survey hit MAX_PROPOSED_JOURNEYS cap', {
          cap: MAX_PROPOSED_JOURNEYS,
          rejectedSlug: slug,
        });
        return JSON.stringify({
          ok: false,
          error: `Already proposed the maximum of ${MAX_PROPOSED_JOURNEYS} journeys. Stop calling tools — the survey is done.`,
        });
      }
      // keyFiles are read verbatim into a PR-linked preview by the downstream
      // journey-import child (chromePreread). Reject anything that isn't
      // plausible UI source so a hijacked survey can't surface secrets.
      const keyFiles = Array.isArray(input.keyFiles) ? input.keyFiles : [];
      const unsafe = keyFiles.filter((f) => !isSafeKeyFile(f));
      if (unsafe.length > 0) {
        log.info('pr survey rejected unsafe keyFiles', { slug, unsafe });
        return JSON.stringify({
          ok: false,
          error: `keyFiles must be UI source files (routes/pages/layouts/styles: .tsx/.jsx/.ts/.js/.vue/.css/.json/.html) and must not point at secrets or config files. Rejected: ${unsafe.join(', ')}. Re-propose with only the journey's UI source files — prefer paths that appear in the diff.`,
        });
      }
      args.usedSlugs.add(slug);
      args.journeys.push({
        slug,
        name: input.name,
        summary: input.summary,
        keyFiles,
        estStateCount: input.estStateCount,
      });
      await args.appendTurn({
        turnIndex: args.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'propose_affected_journey', input: { ...input, slug } }),
      });
      return JSON.stringify({
        ok: true,
        slug,
        message: `Recorded journey "${input.name}" (slug: ${slug}). ${args.journeys.length} proposed so far.`,
      });
    },
  };

  return [listFiles, readFile, readDiff, proposeAffectedJourney];
}

// -- Filesystem helpers (inlined; mirror the unexported helpers in tools.ts) --

async function walkAndGlob(root: string, pattern: string): Promise<string[]> {
  const regex = globToRegex(pattern);
  const out: string[] = [];
  await walk(root, '', out, regex);
  return out.sort();
}

async function walk(root: string, rel: string, out: string[], regex: RegExp): Promise<void> {
  if (out.length >= MAX_LIST_RESULTS * 4) return;
  const abs = path.join(root, rel);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      await walk(root, childRel, out, regex);
    } else if (entry.isFile()) {
      if (regex.test(childRel)) out.push(childRel);
    }
  }
}

function globToRegex(pattern: string): RegExp {
  const expanded = expandBraces(pattern);
  const alternatives = expanded.map(globPartToRegex).join('|');
  return new RegExp(`^(?:${alternatives})$`);
}

function expandBraces(p: string): string[] {
  const m = p.match(/^([^{]*)\{([^}]+)\}(.*)$/);
  if (!m) return [p];
  const [, pre, choices, post] = m;
  return choices.split(',').flatMap((c) => expandBraces(`${pre}${c}${post}`));
}

function globPartToRegex(p: string): string {
  let out = '';
  let i = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        out += '.*';
        i += 2;
        if (p[i] === '/') i++;
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      out += '[^/]';
      i++;
    } else if ('.+^$()|[]\\'.includes(c)) {
      out += '\\' + c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
