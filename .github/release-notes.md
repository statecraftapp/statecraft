## Highlights in v3.3.0

### Broadened Multi-Provider LLM Support
- Added consistent support for **Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama, and custom OpenAI-compatible endpoints** across in-editor chat, personal BYO API keys, and all server-side worker runs.
- Built a shared provider registry (`backend/lib/llmProvider.ts`) and OpenAI Chat Completions ↔ Anthropic Messages translator (`backend/lib/llmTranslation.ts`) with Gemini schema sanitization, `thought_signature` round-tripping, parallel `tool_calls` buffering, mid-stream error forwarding, cached token usage mapping, and API key redaction.
- Added a reusable `LlmKeyForm` across Account → Integrations, inline key gates, and server agent notices, supporting keyless Ollama/custom providers with inline key-shape validation and automatic key erasure when switching to keyless providers.

### Security & Worker Isolation
- Added socket-level DNS-pinned `ssrfSafeFetch` with redirect blocking, post-DNS private/public HTTP enforcement, IPv6 special-use range coverage, bounded response reads, and headers/idle timeouts for user-supplied endpoints.
- Removed shared server LLM API keys from the worker's long-lived environment in favor of per-run scoped handoff over short-lived run tokens.
- Added bounded base64 PNG inlining (5 MB cap, MIME validation, 15s timeout) for Figma imports on non-Anthropic providers, and wired client-disconnect `AbortSignal` propagation across the HTTP runtime and SSE proxy.
