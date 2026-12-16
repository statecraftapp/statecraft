// The Anthropic model every worker agent loop uses.
//
// When the operator sets `ANTHROPIC_MODEL` in `.env`, every run uses that exact
// model. Otherwise `resolveWorkerAnthropicModel` queries Anthropic's
// `/v1/models` catalogue (cached for 1 hour per key) for the latest active
// Claude Opus model, falling back to `DEFAULT_ANTHROPIC_MODEL`
// (`claude-opus-5-5`).

import {
  DEFAULT_ANTHROPIC_MODEL,
  anthropicModelFrom,
  configuredAnthropicModelFrom,
  resolveAnthropicModel,
} from '../../../convex/lib/anthropicModel.js';

export { DEFAULT_ANTHROPIC_MODEL, anthropicModelFrom, configuredAnthropicModelFrom };

/** Synchronous default / pinned model (used when no API call is made, e.g. local-agent bridged runs). */
export const ANTHROPIC_MODEL = anthropicModelFrom(process.env);

/** Resolve the model for a worker run (pinned `ANTHROPIC_MODEL`, or dynamic latest active Opus). */
export async function resolveWorkerAnthropicModel(apiKey?: string | null): Promise<string> {
  return resolveAnthropicModel({ apiKey, env: process.env });
}
