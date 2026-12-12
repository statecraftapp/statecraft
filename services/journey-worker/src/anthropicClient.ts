// The one place an agent loop gets its Anthropic client.
//
// A hosted worker always has a shared `ANTHROPIC_API_KEY`. A local install
// does not: the person running it adds their own key in Account →
// Integrations, and the run picks it up as a BYO override. When neither is
// set, failing here gives the run one readable error instead of the SDK's
// authentication failure on the first model call.
import Anthropic from '@anthropic-ai/sdk';

export const NO_ANTHROPIC_KEY_MESSAGE =
  'No Anthropic API key is set, so this cannot run on the server. Add your key in Account → Integrations, or ask whoever runs this server to set ANTHROPIC_API_KEY. Imports also work without a key when you use your own coding agent.';

export function createAnthropic(apiKey: string): Anthropic {
  if (!apiKey.trim()) {
    throw new Error(NO_ANTHROPIC_KEY_MESSAGE);
  }
  return new Anthropic({ apiKey });
}
