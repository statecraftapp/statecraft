// Entry point for agent loops to obtain an LLM client.
//
// Accepts a full `ResolvedLlmConfig` (fetched per-run from the backend via
// `fetchRunKey`) or a legacy Anthropic API key string.
import type Anthropic from '@anthropic-ai/sdk';
import { createLlmClient, type ResolvedLlmConfig } from './llmProvider.js';

export const NO_ANTHROPIC_KEY_MESSAGE =
  'No LLM provider is configured, so this cannot run on the server. Add an API key in Account → Integrations, set ANTHROPIC_API_KEY, or configure LLM_PROVIDER (openai, gemini, openrouter, ollama, custom). Without a key, runs started from the desktop app or with statecraft export, propose or pr-review use the local coding agent instead.';

export function createAnthropic(configOrKey: ResolvedLlmConfig | string): Anthropic {
  return createLlmClient(configOrKey, process.env);
}
