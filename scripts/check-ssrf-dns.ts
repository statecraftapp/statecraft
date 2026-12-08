// The post-resolution half of TEST_REGISTRY §2.1 S1, the one SSRF guard with
// no automated coverage.
//
// `checkGitHostForSsrf` inspects a string, and a string reveals nothing about
// where it points. The scenario the guard is written for is a host that was
// public when the credential was saved and repointed at `10.x` afterwards, so
// the only check that catches it is `hostResolvesPrivate` in the worker's
// `repoIngest/git.ts`, run immediately before `git` is spawned. This asserts
// that link, against the real function rather than a copy of it.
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

let failures = 0;

async function expect(label: string, host: string, wantPrivate: boolean): Promise<void> {
  let got: boolean;
  try {
    got = await hostResolvesPrivate(host);
  } catch (err) {
    failures++;
    console.error(`  ✗ ${label} (${host})\n      threw: ${String(err)}`);
    return;
  }
  if (got === wantPrivate) {
    console.log(`  ✓ ${label} (${host})`);
    return;
  }
  failures++;
  console.error(
    `  ✗ ${label} (${host})\n      expected refuse=${wantPrivate}\n      got      refuse=${got}`,
  );
}

console.log('hostResolvesPrivate — must refuse:');
// nip.io is a public hostname that resolves to whatever IPv4 is in its label.
// No DNS account needed, and it is exactly the shape the guard exists for: a
// name that passes every string check and points somewhere private.
await expect('a public name resolving to RFC1918', '10.0.0.1.nip.io', true);
await expect('a public name resolving to loopback', '127.0.0.1.nip.io', true);
await expect('a public name resolving to cloud metadata', '169.254.169.254.nip.io', true);
// Fails closed: an unresolvable host must refuse rather than fall through to
// `git`.
await expect('an unresolvable host', 'no-such-host.statecraft-invalid', true);
// The literal cases, which the string guard also covers. They are here to prove
// this function does not rely on having been called after it.
await expect('a literal private IP', '10.0.0.1', true);
await expect('a literal metadata IP', '169.254.169.254', true);

console.log('\nhostResolvesPrivate — must allow:');
await expect('gitlab.com', 'gitlab.com', false);
await expect('github.com', 'github.com', false);

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  console.error('If nip.io is down, substitute an A record on a domain you own.');
  process.exit(1);
}
console.log('\nAll SSRF DNS assertions passed.');
