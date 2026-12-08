// Per-turn token accounting for the streaming agent loops.
//
// Both `message_start.usage` and `message_delta.usage` report totals that are
// *cumulative for the same message* — the SDK's `MessageDeltaUsage` documents
// every field as "the cumulative number of ... tokens". The loops used to add
// both events into a running total, which counts each turn's input and cache
// figures twice over. Those totals flow into `convex/billing/agentCredits.ts`,
// so the inflation lands on the user's credit balance as well as our own
// dashboards.
//
// So: accumulate per turn by *assignment*, then fold one turn total into the
// run total once the stream closes. Assignment is also correct if the API
// emits several `message_delta` events (output_tokens is cumulative too), and
// the `typeof === 'number'` guards mean a null or absent field on the delta
// leaves the value `message_start` established rather than zeroing it.

export interface TurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

export function emptyUsage(): TurnUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
}

/**
 * Fold one stream event's `usage` payload into the turn's running figures.
 * Assigns rather than adds, because the payload is cumulative.
 */
export function mergeTurnUsage(turn: TurnUsage, usage: unknown): void {
  if (!usage || typeof usage !== 'object') return;
  const u = usage as Record<string, unknown>;
  if (typeof u.input_tokens === 'number') turn.input_tokens = u.input_tokens;
  if (typeof u.output_tokens === 'number') turn.output_tokens = u.output_tokens;
  if (typeof u.cache_creation_input_tokens === 'number') {
    turn.cache_creation_input_tokens = u.cache_creation_input_tokens;
  }
  if (typeof u.cache_read_input_tokens === 'number') {
    turn.cache_read_input_tokens = u.cache_read_input_tokens;
  }
}

/** Add a completed turn's usage into the run total. */
export function addTurnUsage(total: TurnUsage, turn: TurnUsage): void {
  total.input_tokens += turn.input_tokens;
  total.output_tokens += turn.output_tokens;
  total.cache_creation_input_tokens += turn.cache_creation_input_tokens;
  total.cache_read_input_tokens += turn.cache_read_input_tokens;
}
