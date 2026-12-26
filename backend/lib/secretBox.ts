// AES-GCM encrypt-at-rest for small secrets (BYO LLM keys and third-party
// integration tokens). The caller supplies the raw secret string from its env
// var, and we derive a stable 256-bit key via SHA-256. Shared by
// `agentKeys.ts` and `integrations.ts`.

function b64encode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// No explicit return annotation: inference yields an ArrayBuffer-backed
// Uint8Array (satisfies the worker's stricter BufferSource check) without the
// `Uint8Array<ArrayBuffer>` generic syntax the app's older lib rejects.
function b64decode(s: string) {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export interface SecretBlob {
  ciphertext: string;
  iv: string;
}

export async function encryptSecret(secret: string, plaintext: string): Promise<SecretBlob> {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  return { ciphertext: b64encode(new Uint8Array(buf)), iv: b64encode(iv) };
}

export async function decryptSecret(secret: string, blob: SecretBlob): Promise<string> {
  const key = await deriveKey(secret);
  const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(blob.iv) }, key, b64decode(blob.ciphertext));
  return new TextDecoder().decode(buf);
}
