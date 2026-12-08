// Which ways in a deployment offers, read from its environment.
//
// A team server may have no email service, and no GitHub or Google OAuth app.
// Each is optional: sign-in degrades to what is configured rather than
// offering a button that fails or a code that never arrives.

export function emailConfigured(): boolean {
  return !!process.env.MAILERSEND_API_KEY && !!process.env.MAILERSEND_FROM;
}

export function githubSignInConfigured(): boolean {
  return !!process.env.AUTH_GITHUB_ID && !!process.env.AUTH_GITHUB_SECRET;
}

export function googleSignInConfigured(): boolean {
  return !!process.env.AUTH_GOOGLE_ID && !!process.env.AUTH_GOOGLE_SECRET;
}

/**
 * `SIGN_UP_EMAILS`: comma-separated addresses and `@domain` entries allowed to
 * create an account. Unset means anyone who can reach the server. Existing
 * accounts are unaffected. Without email configured, a password sign-up does
 * not prove the address, so on such a server this limits who can sign up by
 * GitHub or Google, and only the domain of a password sign-up.
 */
export function signUpAllowed(email: string | undefined): boolean {
  const raw = process.env.SIGN_UP_EMAILS?.trim();
  if (!raw) return true;
  if (!email) return false;
  const address = email.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf('@'));
  return raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => (entry.startsWith('@') ? entry === domain : entry === address));
}
