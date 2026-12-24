// The post-resolution half of TEST_REGISTRY §2.1 S1, the one SSRF guard with
// no automated coverage.
//
// `checkGitHostForSsrf` inspects a string, and a string reveals nothing about
// where it points. The scenario the guard is written for is a host that was
// public when the credential was saved and repointed at `10.x` or the metadata
// address afterwards, so the only check that catches it is `hostResolvesPrivate`
// in the worker's `repoIngest/git.ts`, run immediately before `git` is spawned.
// This asserts that link, against the real function rather than a copy of it.
//
// Git clones may reach private addresses unless the operator sets
// `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`, and never reach cloud metadata. Both
// settings are checked here by passing the options each one produces.
//
// Deliberately not part of `npm run check`: it makes real DNS queries, and a
// hermetic gate that fails on a flaky resolver stops being a gate. Run it by
// hand (`npm run check-ssrf-dns`) when touching the guard, and note it on the
// S1 row when you do.
//
// The full end-to-end row is still worth running once: it needs a subdomain you
// control with a low-TTL A record, connected while public and repointed after.
// This covers everything downstream of that repoint.

import { hostResolvesPrivate } from '../services/journey-worker/src/repoIngest/git';
import { gitHostOptions, type SsrfOptions } from '../backend/lib/ssrfGuard';

const DEFAULT = gitHostOptions({});
const BLOCKED = gitHostOptions({ STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true' });

let failures = 0;

async function expect(label: string, host: string, opts: SsrfOptions, wantRefuse: boolean): Promise<void> {
  let got: boolean;
  try {
    got = await hostResolvesPrivate(host, opts);
  } catch (err) {
    failures++;
    console.error(`  ✗ ${label} (${host})\n      threw: ${String(err)}`);
    return;
  }
  if (got === wantRefuse) {
    console.log(`  ✓ ${label} (${host})`);
    return;
  }
  failures++;
  console.error(
    `  ✗ ${label} (${host})\n      expected refuse=${wantRefuse}\n      got      refuse=${got}`,
  );
}

console.log('hostResolvesPrivate with STATECRAFT_BLOCK_PRIVATE_HOSTS=true — must refuse:');
// nip.io is a public hostname that resolves to whatever IPv4 is in its label.
// No DNS account needed, and it is exactly the shape the guard exists for: a
// name that passes every string check and points somewhere private.
await expect('a public name resolving to RFC1918', '10.0.0.1.nip.io', BLOCKED, true);
await expect('a public name resolving to loopback', '127.0.0.1.nip.io', BLOCKED, true);
await expect('a public name resolving to cloud metadata', '169.254.169.254.nip.io', BLOCKED, true);
// Fails closed: an unresolvable host must refuse rather than fall through to
// `git`.
await expect('an unresolvable host', 'no-such-host.statecraft-invalid', BLOCKED, true);
// The literal cases, which the string guard also covers. They are here to prove
// this function does not rely on having been called after it.
await expect('a literal private IP', '10.0.0.1', BLOCKED, true);
await expect('a literal metadata IP', '169.254.169.254', BLOCKED, true);
await expect('a stored http host on a private IP', 'http://10.0.0.1:3000', BLOCKED, true);

console.log('\nhostResolvesPrivate by default — must refuse:');
await expect('a public name resolving to cloud metadata', '169.254.169.254.nip.io', DEFAULT, true);
await expect('a literal metadata IP', '169.254.169.254', DEFAULT, true);
await expect('an unresolvable host', 'no-such-host.statecraft-invalid', DEFAULT, true);

console.log('\nhostResolvesPrivate by default — must allow:');
await expect('a public name resolving to RFC1918', '10.0.0.1.nip.io', DEFAULT, false);
await expect('a stored http host on loopback', 'http://localhost:3000', DEFAULT, false);
await expect('gitlab.com', 'gitlab.com', DEFAULT, false);
await expect('github.com', 'github.com', DEFAULT, false);

console.log('\nhostResolvesPrivate with STATECRAFT_BLOCK_PRIVATE_HOSTS=true — must allow:');
await expect('gitlab.com', 'gitlab.com', BLOCKED, false);
await expect('a stored host with a port', 'gitlab.com:8443', BLOCKED, false);

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  console.error('If nip.io is down, substitute an A record on a domain you own.');
  process.exit(1);
}
console.log('\nAll SSRF DNS assertions passed.');
