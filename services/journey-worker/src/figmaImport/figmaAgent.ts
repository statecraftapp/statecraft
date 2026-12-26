// Per-frame Figma agent loop. Recreates ONE Figma frame as a Statecraft state.
// A trimmed sibling of `agentLoop.ts`'s streaming loop: same content-block
// reconstruction, but a two-tool surface (commit_state + read_figma_node),
// image-content support (the rendered PNG), and it appends into the pre-minted
// project via FigmaProjectMutator. Frame geometry (x/y/w/h/order) is supplied by
// the caller and stamped on the state — the model doesn't choose coordinates.

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod/v4';
import {
  validate as validateStateCode,
  fragmentWrapIfMultiRoot,
  type ValidateError,
} from '../../../../scripts/stateValidatorCore.js';
import type { ParsedDs } from '../yamlScope.js';
import type { BackendClientWrapper } from '../backendClient.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { log } from '../log.js';
import { fetchNodes, type FigmaAuth } from '../outbound/figmaApi.js';
import { normalizeNode, type NormalizedNode } from './normalizeNode.js';
import { buildFigmaFrameMessage } from './prompts.js';
import type { FigmaProjectMutator } from './figmaMutator.js';
import { applyConversationCacheBreakpoints } from '../cacheBreakpoints.js';
import type { FigmaTurnWriter } from './turns.js';
import { addTurnUsage, emptyUsage, mergeTurnUsage } from '../streamUsage.js';
import { pollStatusSafely } from '../pollStatusSafely.js';
import { runTaskWithLocalAgent, type BridgeChannel } from '../localAgentBridge.js';
import { ANTHROPIC_MODEL, resolveWorkerAnthropicModel } from '../model.js';

export const MODEL = ANTHROPIC_MODEL;
const MAX_TOKENS = 32_000;
const MAX_ITERATIONS = 24;

export interface FrameAgentResult {
  committed: boolean;
  cancelled: boolean;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  };
}

interface Tool {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jsonSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
}

function formatErr(e: ValidateError): { class: string; line: number; column: number; message: string } {
  return { class: e.class, line: e.line, column: e.column, message: e.message };
}

export async function runFigmaFrameAgent(opts: {
  // Null when the user's coding agent builds the frame (`localAgent`).
  anthropic: Anthropic | null;
  llm?: import('../runKey.js').RunLlmConfig;
  /**
   * Set when the user's coding agent carries out this part in place of an
   * Anthropic key. It gets the same prompt and tools. See localAgentBridge.ts.
   */
  localAgent?: BridgeChannel | null;
  systemPrompt: string;
  frame: NormalizedNode;
  imageUrl: string | null;
  target: { stateId: string; name: string; x: number; y: number; width: number; height: number; order: number };
  parsedDs: ParsedDs | null;
  mutator: FigmaProjectMutator;
  figmaCtx: { fileKey: string; token: FigmaAuth };
  client: BackendClientWrapper;
  serviceToken: string;
  runId: Id<'runs'>;
  /**
   * Shared across every frame in this invocation — the transcript is one
   * continuous document, not one per frame. See `turns.ts` for why the index
   * can't restart.
   */
  turns: FigmaTurnWriter;
}): Promise<FrameAgentResult> {
  let committed = false;

  const commitState: Tool = {
    name: 'commit_state',
    description:
      "Record the recreation of this Figma frame as a Statecraft state. Provide a name, a one-line description, and the JSX/template. Uses only components in the DS scope or plain HTML. The JSX is validated before recording — on parse errors, banned identifiers, or unknown components it returns an error and records nothing; fix and retry.",
    jsonSchema: z.toJSONSchema(
      z.object({ name: z.string(), description: z.string(), jsx: z.string() }),
    ),
    run: async (input: { name: string; description: string; jsx: string }) => {
      const ds = opts.parsedDs;
      let warnings: ValidateError[] = [];
      if (ds) {
        const result = validateStateCode({
          code: input.jsx,
          scope: ds.scope,
          scopeNamespaces: ds.scopeNamespaces,
          framework: ds.framework,
          scopeAliases: ds.scope,
          bundleExports: ds.bundleExports,
          tokens: ds.tokens,
        });
        const fatal = result.errors.filter((e) => (e.severity ?? 'error') === 'error');
        warnings = result.errors.filter((e) => e.severity === 'warning');
        if (fatal.length > 0) {
          await opts.turns.toolUse(
            JSON.stringify({ tool: 'commit_state', input, rejected: { errors: fatal } }),
          );
          return JSON.stringify({
            ok: false,
            errors: fatal.map(formatErr),
            hint: 'The JSX did not pass the static check. Fix the issues and call commit_state again.',
          });
        }
      }
      const framework = ds?.framework ?? 'react';
      const jsxToStore = framework === 'react' ? fragmentWrapIfMultiRoot(input.jsx).code : input.jsx;
      try {
        await opts.mutator.appendState({
          id: opts.target.stateId,
          name: opts.target.name || input.name,
          jsx: jsxToStore,
          x: opts.target.x,
          y: opts.target.y,
          width: opts.target.width,
          height: opts.target.height,
          order: opts.target.order,
        });
      } catch (err) {
        return JSON.stringify({
          ok: false,
          errors: [{ class: 'materialization_failed', message: `Could not write state: ${String(err)}` }],
          hint: 'Infrastructure error — try the same call once more.',
        });
      }
      committed = true;
      await opts.turns.toolUse(JSON.stringify({ tool: 'commit_state', input }));
      return JSON.stringify({
        ok: true,
        stateId: opts.target.stateId,
        message: `Recorded state "${opts.target.name}".`,
        warnings: warnings.length ? warnings.map(formatErr) : undefined,
      });
    },
  };

  const readFigmaNode: Tool = {
    name: 'read_figma_node',
    description:
      "Fetch a deeper/normalized subtree for a specific Figma node id from the current file. Use only when the frame data you were given was truncated or you need more detail on a nested node.",
    jsonSchema: z.toJSONSchema(z.object({ nodeId: z.string() })),
    run: async (input: { nodeId: string }) => {
      try {
        const { nodes } = await fetchNodes(opts.figmaCtx.fileKey, [input.nodeId], opts.figmaCtx.token);
        const raw = nodes[input.nodeId];
        if (!raw) return JSON.stringify({ ok: false, error: 'Node not found.' });
        const normalized: NormalizedNode = normalizeNode(raw);
        return JSON.stringify({ ok: true, node: normalized });
      } catch (err) {
        return JSON.stringify({ ok: false, error: String(err) });
      }
    },
  };

  const tools = [commitState, readFigmaNode];

  if (opts.localAgent || !opts.anthropic) {
    if (!opts.localAgent) throw new Error('No model is available to build this frame.');
    const done = await runTaskWithLocalAgent({
      channel: opts.localAgent,
      title: `Build the frame "${opts.target.name}"`,
      systemPrompt: opts.systemPrompt,
      userMessage: buildFigmaFrameMessage(opts.frame, !!opts.imageUrl),
      imageUrl: opts.imageUrl ?? undefined,
      tools,
      isCancelled: async () =>
        (
          await pollStatusSafely('figma:local-agent', opts.runId, () =>
            opts.client.raw.query(opts.client.api.figmaImports.getRunStatus, {
              serviceToken: opts.serviceToken,
              runId: opts.runId,
            }),
          )
        )?.status === 'cancel_requested',
      appendTurn: (role, content) => opts.turns.message(role, content),
      logLabel: String(opts.runId),
    });
    return { committed, cancelled: done.cancelled, usage: emptyUsage() };
  }
  const anthropic = opts.anthropic;
  const model = await resolveWorkerAnthropicModel(opts.llm ?? anthropic.apiKey);
  const toolsByName = new Map(tools.map((t) => [t.name, t]));
  // Cache markers on the last tool + the system prompt, plus rolling markers on
  // the conversation itself (see cacheBreakpoints.ts). 5m is enough: both tools
  // are quick — a Backend commit and a Figma REST fetch — so turn cadence stays
  // well inside the window.
  const CACHE_TTL = '5m' as const;
  const apiTools = tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.jsonSchema,
    ...(i === tools.length - 1 ? { cache_control: { type: 'ephemeral' as const, ttl: CACHE_TTL } } : {}),
  }));

  // First user message: the frame text + (optional) rendered PNG image block.
  let imageBlock: unknown = null;
  if (opts.imageUrl) {
    // For non-Anthropic providers (Gemini, OpenAI, OpenRouter, Ollama, Custom),
    // inline the Figma PNG as base64 (capped at 5 MB) so Gemini's OpenAI-compat
    // endpoint and local servers work without remote URL fetching, and
    // pre-signed Figma S3 URLs are not exposed to third-party downstream models.
    const needsInline = Boolean(opts.llm && opts.llm.provider !== 'anthropic');
    if (needsInline) {
      try {
        const parsedUrl = new URL(opts.imageUrl);
        if (parsedUrl.protocol !== 'https:') {
          log.warn('figma image URL is not https; skipping inline fetch', {
            runId: opts.runId,
            protocol: parsedUrl.protocol,
          });
        } else {
          const MAX_INLINE_BYTES = 5 * 1024 * 1024;
          const imgRes = await fetch(opts.imageUrl, { signal: AbortSignal.timeout(15_000) });
          const contentLen = Number(imgRes.headers.get('content-length'));
          const rawMime = imgRes.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
          const mediaType = /^image\/(png|jpeg|webp|gif)$/.test(rawMime)
            ? rawMime
            : !rawMime
              ? 'image/png'
              : null;
          if (
            !imgRes.ok ||
            !imgRes.body ||
            !mediaType ||
            (Number.isFinite(contentLen) && contentLen > MAX_INLINE_BYTES)
          ) {
            await imgRes.body?.cancel().catch(() => {});
            log.warn('figma image inline skipped; continuing with node tree only', {
              runId: opts.runId,
              status: imgRes.status,
              contentType: rawMime || null,
              contentLength: Number.isFinite(contentLen) ? contentLen : null,
            });
          } else {
            const reader = imgRes.body.getReader();
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;
            let exceeded = false;
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (!value) continue;
                totalBytes += value.byteLength;
                if (totalBytes > MAX_INLINE_BYTES) {
                  exceeded = true;
                  await reader.cancel().catch(() => {});
                  break;
                }
                chunks.push(value);
              }
            } finally {
              reader.releaseLock();
            }
            if (exceeded) {
              log.warn('figma image exceeded 5 MB inline cap; continuing with node tree only', {
                runId: opts.runId,
                totalBytes,
              });
            } else if (totalBytes > 0) {
              const buf = Buffer.concat(chunks, totalBytes);
              imageBlock = {
                type: 'image',
                source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') },
              };
            }
          }
        }
      } catch (err) {
        log.warn('figma image inline fetch failed; continuing with node tree only', {
          runId: opts.runId,
          error: String(err),
        });
      }
    } else {
      imageBlock = { type: 'image', source: { type: 'url', url: opts.imageUrl } };
    }
  }
  const firstContent: unknown[] = [
    { type: 'text', text: buildFigmaFrameMessage(opts.frame, imageBlock !== null) },
    ...(imageBlock ? [imageBlock] : []),
  ];
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
    { role: 'user', content: firstContent },
  ];

  let iterations = 0;
  let cancelled = false;
  const totalUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  while (iterations < MAX_ITERATIONS) {
    const statusBefore = await pollStatusSafely('figma:pre-turn', opts.runId, () =>
      opts.client.raw.query(opts.client.api.figmaImports.getRunStatus, {
        serviceToken: opts.serviceToken,
        runId: opts.runId,
      }),
    );
    if (statusBefore?.status === 'cancel_requested') {
      cancelled = true;
      break;
    }
    iterations++;

    let textBuf = '';
    let thinkingBuf = '';
    let thinkingSig = '';
    let toolName: string | null = null;
    let toolId: string | null = null;
    let toolJson = '';
    let toolExtraContent: Record<string, unknown> | undefined;
    let blockType: 'text' | 'thinking' | 'tool_use' | null = null;
    const finished: Array<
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

    const flushText = async () => {
      if (blockType === 'text' && textBuf.trim()) {
        finished.push({ type: 'text', text: textBuf });
        await opts.turns.message('assistant', textBuf);
      } else if (blockType === 'thinking') {
        if (thinkingSig || thinkingBuf.trim()) {
          finished.push({ type: 'thinking', thinking: thinkingBuf, signature: thinkingSig });
        }
      }
      textBuf = '';
      thinkingBuf = '';
      thinkingSig = '';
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
        { type: 'text', text: opts.systemPrompt, cache_control: { type: 'ephemeral', ttl: CACHE_TTL } },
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
        await flushText();
        const block = ev.content_block;
        if (block?.type === 'text') blockType = 'text';
        else if (block?.type === 'thinking') blockType = 'thinking';
        else if (block?.type === 'tool_use') {
          blockType = 'tool_use';
          toolName = block.name;
          toolId = block.id;
          toolJson = '';
          toolExtraContent =
            block.extra_content && typeof block.extra_content === 'object'
              ? block.extra_content
              : undefined;
        }
      } else if (ev.type === 'content_block_delta') {
        const d = ev.delta;
        if (d?.type === 'text_delta') textBuf += d.text;
        else if (d?.type === 'thinking_delta') thinkingBuf += d.thinking;
        else if (d?.type === 'signature_delta') thinkingSig += d.signature;
        else if (d?.type === 'input_json_delta') toolJson += d.partial_json;
      } else if (ev.type === 'content_block_stop') {
        if (blockType === 'tool_use' && toolId && toolName) {
          let parsedInput: unknown = {};
          try {
            parsedInput = toolJson ? JSON.parse(toolJson) : {};
          } catch (err) {
            log.error('figma tool input parse failed', { runId: opts.runId, toolName, error: String(err) });
          }
          finished.push({
            type: 'tool_use',
            id: toolId,
            name: toolName,
            input: parsedInput,
            ...(toolExtraContent ? { extra_content: toolExtraContent } : {}),
          });
          toolName = null;
          toolId = null;
          toolJson = '';
          toolExtraContent = undefined;
        } else {
          await flushText();
        }
        blockType = null;
      } else if (ev.type === 'message_delta') {
        mergeTurnUsage(turnUsage, ev.usage);
      }
    }
    addTurnUsage(totalUsage, turnUsage);
    await flushText();

    messages.push({ role: 'assistant', content: finished });
    const toolUses = finished.filter((b) => b.type === 'tool_use') as Array<{
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
    }>;

    if (toolUses.length === 0) {
      // Model stopped without a tool call — done (committed or gave up).
      break;
    }

    const toolResults: unknown[] = [];
    for (const tu of toolUses) {
      const tool = toolsByName.get(tu.name);
      let resultText: string;
      if (!tool) {
        resultText = JSON.stringify({ ok: false, error: `Unknown tool ${tu.name}` });
      } else {
        try {
          const schema = tu.name === 'commit_state'
            ? z.object({ name: z.string(), description: z.string(), jsx: z.string() })
            : z.object({ nodeId: z.string() });
          const parsed = schema.parse(tu.input);
          resultText = await tool.run(parsed);
        } catch (err) {
          resultText = JSON.stringify({ ok: false, error: `Tool error: ${String(err)}` });
        }
      }
      toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: resultText });
    }
    messages.push({ role: 'user', content: toolResults });

    // Once the frame is committed, we don't need further turns.
    if (committed) break;
  }

  return { committed, cancelled, usage: totalUsage };
}
