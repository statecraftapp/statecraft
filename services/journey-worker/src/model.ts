// The model every worker agent loop uses.
//
// When a non-Anthropic `LLM_PROVIDER` (openai, gemini, openrouter, ollama,
// custom) is active, returns that provider's configured or default model.
//
// When Anthropic is active and a model is explicitly configured (user BYO
// model, `LLM_MODEL`, or `ANTHROPIC_MODEL`), every run uses that exact model.
// Otherwise `resolveWorkerAnthropicModel` queries Anthropic's `/v1/models`
// catalogue (cached for 1 hour per key) for the latest active Claude Opus
// model, falling back to `DEFAULT_ANTHROPIC_MODEL`.

import {
  DEFAULT_ANTHROPIC_MODEL,
  anthropicModelFrom,
  configuredAnthropicModelFrom,
  resolveAnthropicModel,
} from '../../../backend/lib/anthropicModel.js';
import { resolveLlmConfig, type ResolvedLlmConfig } from './llmProvider.js';

export { DEFAULT_ANTHROPIC_MODEL, anthropicModelFrom, configuredAnthropicModelFrom };

/** Synchronous default / pinned model (used when no API call is made, e.g. local-agent bridged runs). */
export const ANTHROPIC_MODEL = anthropicModelFrom(process.env);

/** Resolve the model for a worker run across the configured LLM provider. */
export async function resolveWorkerAnthropicModel(
  configOrKey?: ResolvedLlmConfig | string | null,
): Promise<string> {
  const llm: ResolvedLlmConfig =
    configOrKey && typeof configOrKey === 'object'
      ? configOrKey
      : resolveLlmConfig(configOrKey ?? '', process.env);

  if (llm.provider !== 'anthropic') {
    return llm.model;
  }
  if (llm.explicitModel && llm.model) {
    return llm.model;
  }
  if (!llm.byoKey) {
    const explicitModel = configuredAnthropicModelFrom({
      ANTHROPIC_MODEL: process.env.LLM_MODEL ?? process.env.ANTHROPIC_MODEL,
    });
    if (explicitModel) {
      return explicitModel;
    }
  }
  return resolveAnthropicModel({
    apiKey: llm.apiKey,
    env: llm.byoKey ? {} : process.env,
  });
}
