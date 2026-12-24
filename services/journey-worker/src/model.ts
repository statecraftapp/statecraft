// The model every worker agent loop uses.
//
// When a non-Anthropic `LLM_PROVIDER` (openai, openrouter, ollama) is active,
// returns that provider's configured or default model.
//
// When Anthropic is active and `ANTHROPIC_MODEL` (or `LLM_MODEL`) is set, every
// run uses that exact model. Otherwise `resolveWorkerAnthropicModel` queries
// Anthropic's `/v1/models` catalogue (cached for 1 hour per key) for the latest
// active Claude Opus model, falling back to `DEFAULT_ANTHROPIC_MODEL`.

import {
  DEFAULT_ANTHROPIC_MODEL,
  anthropicModelFrom,
  configuredAnthropicModelFrom,
  resolveAnthropicModel,
} from '../../../backend/lib/anthropicModel.js';
import { resolveLlmConfig } from './llmProvider.js';

export { DEFAULT_ANTHROPIC_MODEL, anthropicModelFrom, configuredAnthropicModelFrom };

/** Synchronous default / pinned model (used when no API call is made, e.g. local-agent bridged runs). */
export const ANTHROPIC_MODEL = anthropicModelFrom(process.env);

/** Resolve the model for a worker run across the configured LLM provider. */
export async function resolveWorkerAnthropicModel(apiKey?: string | null): Promise<string> {
  const llm = resolveLlmConfig(apiKey ?? '', process.env);
  if (llm.provider !== 'anthropic') {
    return llm.model;
  }
  const explicitModel = process.env.LLM_MODEL?.trim();
  if (explicitModel) {
    return explicitModel;
  }
  return resolveAnthropicModel({ apiKey, env: process.env });
}
