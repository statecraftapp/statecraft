// One place that knows the shape of an invite URL. Both kinds were being built
// inline from `window.location.origin` at three call sites.
//
// The server builds the per-email URL separately in `convex/email.ts` via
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
