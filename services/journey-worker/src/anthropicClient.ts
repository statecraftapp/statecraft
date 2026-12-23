// The one place an agent loop gets its Anthropic client.
//
// The key is the user's own, added in Account → Integrations, or else the
// server's `ANTHROPIC_API_KEY`. A server can have neither. Then a run with a
// coding agent handoff (`localAgentBridge.ts`) never comes here: the user's
// coding agent does the model part. Any other run fails here with one
// readable error instead of the SDK's authentication failure on the first
// model call.
import Anthropic from '@anthropic-ai/sdk';

export const NO_ANTHROPIC_KEY_MESSAGE =
  'No Anthropic API key is set, so this cannot run on the server. Add your key in Account → Integrations, or ask whoever runs this server to set ANTHROPIC_API_KEY. Without a key, runs started from the desktop app or with statecraft export, propose or pr-review use your own coding agent instead.';

export function createAnthropic(apiKey: string): Anthropic {
  if (!apiKey.trim()) {
    throw new Error(NO_ANTHROPIC_KEY_MESSAGE);
  }
  return new Anthropic({ apiKey });
}
