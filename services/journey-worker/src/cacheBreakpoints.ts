// Rolling prompt-cache breakpoints for the conversation body.
//
// Every agent loop here marks `tools` (last schema) and `system` with
// `cache_control`, which caches the static prefix. Nothing marked the
// `messages` array, so the conversation itself, which on a large monorepo
// import grows ~8k tokens a turn from read_file / grep / try_build output,
// was re-sent at full price on every single turn. A 37-turn DS import spent
// 5.4M input tokens that way against only 1.08M cache reads (~29k/turn: the
// static prefix, and nothing else).
//
// The API allows 4 breakpoints per request and those two leave 2 spare. Mark
// the last content block of the newest turn each iteration and keep the
// previous turn's mark alive: on request N+1 the new breakpoint walks back
// through the API's 20-block lookback, finds the entry request N wrote, and
// reads the whole prior history at 0.1x while paying a write only for its own
// delta.
//
// Keeping two marks rather than one costs nothing, since re-marking an
// already-cached prefix is a read rather than a new write, and it covers
// turns that append more than 20 blocks at once via parallel tool calls,
// which a single trailing mark would overshoot.
//
// This changes only cache directives, never content: the model receives a
// byte-identical message history either way.

/** Max breakpoints per request is 4; `tools` + `system` already claim 2. */
const MESSAGE_BREAKPOINTS = 2;

export type CacheTtl = '5m' | '1h';

/**
 * `cache_control` is not accepted on thinking blocks. In today's loops the
 * marked block is always a `tool_result` or `tool_use`, since an assistant
 * turn only gets replayed when it ended in a tool call and the loops break
 * out otherwise. That is a property of the control flow, not of this
 * function, so this walks past thinking blocks in case a future loop replays
 * a text-or-thinking-terminal turn and would otherwise start 400ing on every
 * request.
 */
function markableIndex(content: unknown[]): number {
  for (let i = content.length - 1; i >= 0; i--) {
    const type = (content[i] as Record<string, unknown>)?.type;
    if (type !== 'thinking' && type !== 'redacted_thinking') return i;
  }
  return -1;
}

/**
 * Mark the newest `MESSAGE_BREAKPOINTS` turns for caching and clear any older
 * marks. Mutates `messages` in place; call it immediately before each
 * `messages.create`, after the turn's messages have been pushed.
 *
 * Messages whose `content` is a bare string are skipped, since `cache_control`
 * is a per-block field and a turn has to be in block form to carry one. Loops
 * seed their first user turn as a block array for this reason.
 */
export function applyConversationCacheBreakpoints(
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>,
  ttl: CacheTtl,
): void {
  let marked = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i].content;
    if (!Array.isArray(content) || content.length === 0) continue;
    const target = markableIndex(content);
    if (target < 0) continue;
    const block = content[target] as Record<string, unknown>;
    if (marked < MESSAGE_BREAKPOINTS) {
      block.cache_control = { type: 'ephemeral', ttl };
      marked++;
    } else if (block.cache_control !== undefined) {
      // Dropping a stale mark is safe: `cache_control` is a directive, not
      // cached content, so removing it doesn't change the prefix bytes or
      // invalidate anything downstream. The server-side entry lives out its
      // TTL regardless; we just stop asking to read at that point.
      delete block.cache_control;
    }
  }
}
