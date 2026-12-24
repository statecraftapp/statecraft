// One place that knows the shape of an invite URL. Both kinds were being built
// inline from `window.location.origin` at three call sites.
//
// The server builds the per-email URL separately in `backend/email.ts` via
// `siteUrl()`, because it has no `window`. Team join links send no email, so
// they have no server-side equivalent.

export function inviteLinkUrl(token: string): string {
  return `${window.location.origin}/invite/${token}`;
}

export function joinLinkUrl(token: string): string {
  return `${window.location.origin}${joinLinkPath(token)}`;
}

export function joinLinkPath(token: string): string {
  return `/join/${token}`;
}

/**
 * The join token for the current URL, or null if this isn't a join page.
 * Used by `AuthGate`, which sits above the router and so has no route params.
 */
export function joinTokenFromPath(pathname: string): string | null {
  const match = /^\/join\/([^/?#]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

/** The invite token for the current URL, or null if this isn't an invite page. */
export function inviteTokenFromPath(pathname: string): string | null {
  const match = /^\/invite\/([^/?#]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

// Set when someone opens an invite or join link signed out. Once they have
// signed in or signed up, the link's page accepts it for them, rather than
// asking "Join Acme?" a second time.
const AUTO_ACCEPT_KEY = 'statecraft:autoAccept';

export function rememberAutoAccept(token: string): void {
  sessionStorage.setItem(AUTO_ACCEPT_KEY, token);
}

/** True once for the token that was remembered, then forgotten. */
export function takeAutoAccept(token: string): boolean {
  if (sessionStorage.getItem(AUTO_ACCEPT_KEY) !== token) return false;
  sessionStorage.removeItem(AUTO_ACCEPT_KEY);
  return true;
}

/** A one-time link a server admin makes so someone can choose a new password. */
export function resetLinkUrl(token: string): string {
  return `${window.location.origin}/reset-password/${token}`;
}

export function resetTokenFromPath(pathname: string): string | null {
  const match = /^\/reset-password\/([^/?#]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}
