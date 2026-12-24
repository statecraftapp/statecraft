// Single-use CSRF nonces for outbound OAuth dances (issue #207 Phase 2).
//
// Two different things are called `state`, and conflating them is a CSRF hole:
//
//   - The GitHub App install round-trip uses `state` as an app-relative return
//     path. GitHub round-trips it through the install flow and
//     `src/routes/GithubInstalledRoute.tsx` navigates to it, guarded by
//     `startsWith('/') && !startsWith('//')`. Nothing is stored server-side.
//   - An OAuth `state` must be an unguessable nonce minted by us, stored, and
//     consumed exactly once. Otherwise an attacker can hand a victim a callback
//     URL and get their own account linked.
//
// This module is the second one. The return path rides alongside the nonce, in
// the stored row, rather than being the nonce.
//
// Pure, with no Backend imports, so the generator can be unit-asserted. The DB
// half lives in `backend/oauthStates.ts`.

export const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * 256 bits of CSPRNG, base64url. Unguessable is the entire security property:
 * a predictable state lets an attacker forge a callback.
 */
export function generateOAuthState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
