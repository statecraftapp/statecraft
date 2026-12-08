// The `/auth/desktop` redirect whitelist, the security boundary of the PKCE
// sign-in handoff.
//
// The page mints a one-shot ticket and then navigates to whatever `redirect`
// says. `validateDesktopRedirect` is the only thing deciding where that is, so
// a hole here hands a live ticket to somewhere it should not go. It grew a
// second arm when `statecraft login` moved to a browser handoff (loopback HTTP
// alongside the tray's deep link), and a widening like that wants a gate rather
// than a memory of having tested it once.
//
// Hermetic: pure string checks, no network, no DNS. So unlike
// `check-ssrf-dns.ts` this one belongs in `npm run check`.
//
// Scope: the desktop channel only. The extension channel's whitelist keys off
// `import.meta.env.PROD`, which is falsy outside Vite, so asserting it here
// would test the dev branch and quietly claim the prod one. See the `ENV` note
// in `browserAuthChannels.ts`.

import { validateDesktopRedirect } from '../src/routes/browserAuthChannels';

let failures = 0;

function expect(label: string, raw: string, want: string | null): void {
  const got = validateDesktopRedirect(raw);
  if (got === want) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failures++;
  console.error(`  ✗ ${label}\n      input:    ${raw}\n      expected: ${want}\n      got:      ${got}`);
}

console.log('validateDesktopRedirect — must ACCEPT:');
expect('tray deep link (prod scheme)', 'statecraft://auth-callback', 'statecraft://auth-callback');
expect(
  'tray deep link (dev scheme)',
  'statecraft-dev://auth-callback',
  'statecraft-dev://auth-callback',
);
expect(
  'CLI loopback callback',
  'http://127.0.0.1:54321/callback',
  'http://127.0.0.1:54321/callback',
);
expect(
  'loopback, query stripped — the page appends its own ?ticket=…',
  'http://127.0.0.1:54321/callback?evil=1#frag',
  'http://127.0.0.1:54321/callback',
);

console.log('\nvalidateDesktopRedirect — must REFUSE:');
// An attacker-supplied redirect must not receive the ticket.
expect('a remote host', 'http://evil.example/callback', null);
expect('https remote host', 'https://evil.example/callback', null);
// `localhost` is a name, resolvable to ::1 or repointable in /etc/hosts, so it
// is not the same guarantee as the literal loopback address.
expect('localhost by name', 'http://localhost:54321/callback', null);
expect('IPv6 loopback literal', 'http://[::1]:54321/callback', null);
// A host that merely starts with the loopback address.
expect('prefix-matching host', 'http://127.0.0.1.evil.example/callback', null);
expect('userinfo pointing elsewhere', 'http://127.0.0.1@evil.example/callback', null);
// Path is pinned, so the handoff can't be aimed at an arbitrary local endpoint.
expect('wrong path', 'http://127.0.0.1:54321/exfiltrate', null);
expect('path traversal', 'http://127.0.0.1:54321/callback/../admin', null);
// Privileged ports are never what `bind(127.0.0.1:0)` hands out, and a system
// service listening on one shouldn't be a valid target.
expect('privileged port', 'http://127.0.0.1:80/callback', null);
expect('no port', 'http://127.0.0.1/callback', null);
// https to loopback would mean a cert we don't have; only the CLI's plain
// listener is real.
expect('https loopback', 'https://127.0.0.1:54321/callback', null);
// The deep-link arm must stay as narrow as it was.
expect('unknown scheme', 'evil://auth-callback', null);
expect('right scheme, wrong host', 'statecraft://not-auth-callback', null);
expect('not a URL at all', 'not a url', null);
expect('empty', '', null);

if (failures > 0) {
  console.error(`\n${failures} redirect check(s) failed.`);
  process.exit(1);
}
console.log('\nAll redirect checks passed.');
