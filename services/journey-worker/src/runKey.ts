// The Anthropic key for one run.
//
// The worker holds no key of its own. The server keeps the shared
// `ANTHROPIC_API_KEY` and gives it out run by run, for the run's own token.
// The run owner's own key is used first when they have saved one.

import type { BackendClientWrapper } from './backendClient.js';
import { describeError } from './errors.js';

export interface RunKey {
  /** Empty when no key is set. `createAnthropic` then fails with the reason. */
  apiKey: string;
  /** True for the run owner's own key. */
  byoKey: boolean;
}

/** Fetch the key, trying twice. Throws when the server does not answer. */
export async function fetchRunKey(
  client: Pick<BackendClientWrapper, 'getAnthropicKeyForRun'>,
  runToken: string,
  runId: string,
): Promise<RunKey> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { apiKey, byoKey } = await client.getAnthropicKeyForRun(runToken, runId);
      return { apiKey: apiKey ?? '', byoKey };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Could not get the Anthropic key for this run: ${describeError(lastError)}`);
}
