// Encryption-at-rest for `gitConnections` tokens (issue #207).
//
// Extracted from `gitConnections.ts` to break an import cycle: Phase 2 made
// `gitConnections` depend on `lib/gitCredential` (for the refresh-then-decrypt
// path the pickers need), while `lib/gitCredential` already depended on
// `gitConnections` for this decrypt helper. ESM tolerates that cycle because
// both sides only touch each other at call time, but a cycle across a bundler
// boundary can break without warning.
//
// The crypto itself is `lib/secretBox`, shared with BYO Anthropic keys and the
// Linear/Notion integration tokens. Only the key-resolution policy lives here.

import { throwAppError } from './appErrors';
import { decryptSecret, encryptSecret, type SecretBlob } from './secretBox';

/**
 * A dedicated secret is preferred (key separation from BYO keys and integration
 * tokens), but fall back down the same chain `integrations.ts` uses so the
 * feature works before a dedicated one is provisioned. Every deployment already
 * has `AGENT_KEY_ENC_SECRET`.
 */
export function gitConnectionEncSecret(): string {
  const secret =
    process.env.GIT_CONNECTION_ENC_SECRET ??
    process.env.INTEGRATION_ENC_SECRET ??
    process.env.AGENT_KEY_ENC_SECRET;
  if (!secret) {
    throwAppError('PRECONDITION', {
      hint: 'git-connection-enc-secret-missing',
      message:
        'No encryption secret is configured (GIT_CONNECTION_ENC_SECRET / INTEGRATION_ENC_SECRET / AGENT_KEY_ENC_SECRET) — cannot store git credentials.',
    });
  }
  return secret;
}

/** Action-only: `secretBox` needs WebCrypto randomness for the IV. */
export function encryptConnectionSecret(plaintext: string): Promise<SecretBlob> {
  return encryptSecret(gitConnectionEncSecret(), plaintext);
}

/** Action-only. */
export function decryptConnectionToken(blob: SecretBlob): Promise<string> {
  return decryptSecret(gitConnectionEncSecret(), blob);
}
