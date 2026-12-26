// Browser-side agent loop for the in-editor chat. Mirrors the journey-worker's
// manual streaming loop (services/journey-worker/src/agentLoop.ts) but runs in
// the browser: each model turn is a POST to the Backend httpAction proxy
// (/api/editor-agent/stream), which holds the Anthropic key. We reconstruct the
// content blocks from the forwarded SSE, execute tool_use calls locally against
// ProjectContext (via toolsByName), and loop until a turn emits no tool calls.

import type { AnthropicTool } from './editorTools';

export class ProxyError extends Error {
  status?: number;
  action?: string;
  constructor(message: string, status?: number, action?: string) {
    super(message);
    this.name = 'ProxyError';
    this.status = status;
    this.action = action;
  }
}

// Content blocks as the Anthropic API shapes them. `thinking` blocks must be
// echoed back verbatim (with their signature) on the next turn.
export type AssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
      extra_content?: Record<string, unknown>;
    };

export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string };

export type AnthropicMessage =
  | { role: 'user'; content: string | Array<ToolResultBlock | { type: 'text'; text: string }> }
  // Assistant content is `AssistantBlock[]` within a live loop (so tool_use /
  // thinking blocks round-trip), but the API also accepts a plain string,
  // which replayed text-only history uses.
  | { role: 'assistant'; content: string | AssistantBlock[] };

export interface RunLoopCallbacks {
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  // A finished assistant turn (its blocks). Fired once per model turn.
  onAssistantTurn?: (blocks: AssistantBlock[]) => void;
  // A tool is about to run / has run. For rendering tool chips + transcript.
  onToolStart?: (block: { id: string; name: string; input: unknown }) => void;
  onToolResult?: (toolUseId: string, name: string, result: string) => void;
  onError?: (message: string, status?: number) => void;
}

export interface RunLoopOptions extends RunLoopCallbacks {
  siteUrl: string;
  // Re-read per turn so a token refresh mid-conversation is picked up.
  getAuthToken: () => Promise<string | null>;
  workspaceId: string;
  // Stable conversation id; the proxy stamps usage events with it.
  runId: string;
  model?: string;
  system: string;
  apiTools: AnthropicTool[];
  // Tool inputs are model-supplied JSON; each tool narrows its own shape.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toolsByName: Map<string, (input: any) => Promise<string>>;
  // Initial conversation: typically [{ role:'user', content: <prompt> }] plus
  // any prior history.
  messages: AnthropicMessage[];
  signal?: AbortSignal;
  maxIterations?: number;
}

const DEFAULT_MAX_ITERATIONS = 30;

interface TurnResult {
  blocks: AssistantBlock[];
  stopReason: string | null;
  resolvedModel?: string;
}

// One model turn: stream from the proxy and reconstruct the content blocks.
async function runTurn(
  opts: RunLoopOptions,
  messages: AnthropicMessage[],
): Promise<TurnResult> {
  const token = await opts.getAuthToken();
  if (!token) {
    throw new ProxyError('You are signed out — sign in to use chat.', 401);
  }

  const res = await fetch(`${opts.siteUrl.replace(/\/$/, '')}/api/editor-agent/stream`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      workspaceId: opts.workspaceId,
      runId: opts.runId,
      model: opts.model,
      system: opts.system,
      tools: opts.apiTools,
      messages,
    }),
    signal: opts.signal,
  });

  if (!res.ok || !res.body) {
    let detail = '';
    let parsed: { error?: string; detail?: string; action?: string } | null = null;
    try {
      parsed = await res.json();
      detail = [parsed?.error, parsed?.detail].filter(Boolean).join(': ');
    } catch {
      /* non-JSON */
    }
    throw new ProxyError(detail || `Request failed (${res.status})`, res.status, parsed?.action);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const finished: AssistantBlock[] = [];
  let curType: 'text' | 'thinking' | 'tool_use' | null = null;
  let textBuf = '';
  let thinkBuf = '';
  let sigBuf = '';
  let toolName: string | null = null;
  let toolId: string | null = null;
  let toolJson = '';
  let toolExtraContent: Record<string, unknown> | undefined;
  let stopReason: string | null = null;

  const flushTextOrThinking = () => {
    if (curType === 'text' && textBuf) {
      finished.push({ type: 'text', text: textBuf });
    } else if (curType === 'thinking' && (sigBuf || thinkBuf)) {
      finished.push({ type: 'thinking', thinking: thinkBuf, signature: sigBuf });
    }
    textBuf = '';
    thinkBuf = '';
    sigBuf = '';
  };

  // Anthropic SSE event — loosely typed; we read a handful of known fields.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handleEvent = (ev: any) => {
    switch (ev.type) {
      case 'content_block_start':
        flushTextOrThinking();
        if (ev.content_block?.type === 'text') curType = 'text';
        else if (ev.content_block?.type === 'thinking') curType = 'thinking';
        else if (ev.content_block?.type === 'tool_use') {
          curType = 'tool_use';
          toolName = ev.content_block.name;
          toolId = ev.content_block.id;
          toolJson = '';
          toolExtraContent =
            ev.content_block.extra_content && typeof ev.content_block.extra_content === 'object'
              ? ev.content_block.extra_content
              : undefined;
        }
        break;
      case 'content_block_delta': {
        const d = ev.delta;
        if (d?.type === 'text_delta') {
          textBuf += d.text;
          opts.onTextDelta?.(d.text);
        } else if (d?.type === 'thinking_delta') {
          thinkBuf += d.thinking;
          opts.onThinkingDelta?.(d.thinking);
        } else if (d?.type === 'signature_delta') {
          sigBuf += d.signature;
        } else if (d?.type === 'input_json_delta') {
          toolJson += d.partial_json;
        }
        break;
      }
      case 'content_block_stop':
        if (curType === 'tool_use' && toolId && toolName) {
          let input: unknown = {};
          try {
            input = toolJson ? JSON.parse(toolJson) : {};
          } catch {
            input = {};
          }
          finished.push({
            type: 'tool_use',
            id: toolId,
            name: toolName,
            input,
            ...(toolExtraContent ? { extra_content: toolExtraContent } : {}),
          });
          toolName = null;
          toolId = null;
          toolJson = '';
          toolExtraContent = undefined;
        } else {
          flushTextOrThinking();
        }
        curType = null;
        break;
      case 'message_delta':
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        break;
      case 'error':
        throw new ProxyError(ev.error?.message ?? 'LLM stream error', 502);
      default:
        break;
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      handleEvent(JSON.parse(payload));
    } catch (err) {
      if (err instanceof ProxyError) throw err;
      // Ignore non-JSON keepalive lines.
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      processLine(buffer);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  flushTextOrThinking();
  const resolvedProvider = res.headers.get('x-statecraft-provider')?.trim() || undefined;
  const resolvedModel =
    !resolvedProvider || resolvedProvider === 'anthropic'
      ? res.headers.get('x-statecraft-model')?.trim() || undefined
      : undefined;
  return { blocks: finished, stopReason, resolvedModel };
}

// Drive the multi-turn loop. Returns when the model stops calling tools, an
// error is hit, or the abort signal fires.
export async function runEditorAgentLoop(opts: RunLoopOptions): Promise<void> {
  const messages: AnthropicMessage[] = [...opts.messages];
  const maxIter = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  let pinnedModel = opts.model;

  for (let i = 0; i < maxIter; i++) {
    if (opts.signal?.aborted) return;

    let turn: TurnResult;
    try {
      turn = await runTurn(pinnedModel ? { ...opts, model: pinnedModel } : opts, messages);
      if (!pinnedModel && turn.resolvedModel) {
        pinnedModel = turn.resolvedModel;
      }
    } catch (err) {
      if (opts.signal?.aborted) return;
      if (err instanceof ProxyError) {
        opts.onError?.(err.message, err.status);
      } else {
        opts.onError?.(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    messages.push({ role: 'assistant', content: turn.blocks });
    opts.onAssistantTurn?.(turn.blocks);

    const toolUses = turn.blocks.filter(
      (b): b is Extract<AssistantBlock, { type: 'tool_use' }> => b.type === 'tool_use',
    );
    if (toolUses.length === 0) return; // Done — model ended its turn.

    if (opts.signal?.aborted) return;

    const results: ToolResultBlock[] = [];
    for (const tu of toolUses) {
      opts.onToolStart?.({ id: tu.id, name: tu.name, input: tu.input });
      const run = opts.toolsByName.get(tu.name);
      let content: string;
      if (!run) {
        content = JSON.stringify({ ok: false, error: `Unknown tool: ${tu.name}` });
      } else {
        try {
          content = await run(tu.input);
        } catch (err) {
          content = JSON.stringify({
            ok: false,
            error: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      results.push({ type: 'tool_result', tool_use_id: tu.id, content });
      opts.onToolResult?.(tu.id, tu.name, content);
      if (opts.signal?.aborted) return;
    }

    messages.push({ role: 'user', content: results });
  }

  opts.onError?.('Reached the maximum number of steps for one message.');
}
