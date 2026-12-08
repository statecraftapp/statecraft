// Offline admin key for a Convex open-source backend.
//
// The stock `npx convex dev` local deployment asks Convex's cloud to mint its
// admin key, so it needs a network connection and a Convex account flow. A
// local Statecraft install must work with neither, so this re-implements the
// one function involved: keybroker's `issue_admin_key`
// (get-convex/convex-backend, crates/keybroker/src/broker.rs + encryptor.rs).
//
//   key  = KBKDF-CTR-HMAC-SHA256(instanceSecret, label = "admin key")[0..16]
//   body = AdminKey proto { issued_s = now, member_id = 0 }
//   seal = AES-128-GCM-SIV(key, random 12-byte nonce, aad = [version])
//   key  = `${instanceName}|${hex(version ‖ nonce ‖ ciphertext ‖ tag)}`
//
// Verified against backend `precompiled-2026-11-21-cf39368`. If a backend bump
// starts answering 401 BadAdminKey, this format is the first suspect.
import { createHmac, randomBytes } from 'node:crypto';
import { gcmsiv } from '@noble/ciphers/aes';

const ADMIN_KEY_VERSION = 1;

function varint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

export function issueAdminKey(instanceName, instanceSecretHex) {
  const secret = Buffer.from(instanceSecretHex, 'hex');
  if (secret.length !== 32) throw new Error('instance secret must be 32 bytes of hex');
  // KBKDF in counter mode, one block: HMAC(secret, be32(1) ‖ label).
  const key = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from('admin key')]))
    .digest()
    .subarray(0, 16);
  // AdminKey proto: field 2 `issued_s` (varint), field 3 `member_id` (varint,
  // oneof, so encoded even when 0). `instance_name` and `is_read_only` unset.
  const proto = Buffer.from([
    0x10, ...varint(Math.floor(Date.now() / 1000)),
    0x18, ...varint(0),
  ]);
  const nonce = randomBytes(12);
  const sealed = gcmsiv(key, nonce, Buffer.from([ADMIN_KEY_VERSION])).encrypt(proto);
  const body = Buffer.concat([Buffer.from([ADMIN_KEY_VERSION]), nonce, Buffer.from(sealed)]);
  return `${instanceName}|${body.toString('hex')}`;
}
