// Entry point for agent loops to obtain an LLM client.
//
// By default, uses Anthropic with the run owner's key (Account → Integrations)
// or the server's `ANTHROPIC_API_KEY`. When `LLM_PROVIDER` (or provider-specific
// env vars for OpenAI, OpenRouter, or Ollama) is configured, `createLlmClient`
// returns an Anthropic-compatible adapter backed by that provider.
import type Anthropic from '@anthropic-ai/sdk';
import { createLlmClient } from './llmProvider.js';

export const NO_ANTHROPIC_KEY_MESSAGE =
  'No Anthropic API key is set, so this cannot run on the server. Add a key in Account → Integrations, set ANTHROPIC_API_KEY, or configure LLM_PROVIDER (openai, openrouter, ollama). Without a key, runs started from the desktop app or with statecraft export, propose or pr-review use the local coding agent instead.';

export function createAnthropic(apiKey: string): Anthropic {
  return createLlmClient(apiKey, process.env);
}
