// Which ways in a deployment offers, read from its environment.
//
// A team server may have no email service, and no GitHub or Google OAuth app.
// Each is optional: sign-in degrades to what is configured rather than
// offering a button that fails or a code that never arrives.

// A sending address, plus SMTP or MailerSend to send through.
export function emailConfigured(): boolean {
  const from = process.env.EMAIL_FROM?.trim() || process.env.MAILERSEND_FROM?.trim();
  return !!from && (!!process.env.SMTP_URL?.trim() || !!process.env.MAILERSEND_API_KEY?.trim());
}

export function githubSignInConfigured(): boolean {
  return !!process.env.AUTH_GITHUB_ID && !!process.env.AUTH_GITHUB_SECRET;
}

export function googleSignInConfigured(): boolean {
  return !!process.env.AUTH_GOOGLE_ID && !!process.env.AUTH_GOOGLE_SECRET;
}

/**
 * `SIGN_UP_EMAILS`: comma-separated addresses and `@domain` entries that may
 * create an account without an invitation. `*` lets anyone sign up. Unset
 * means nobody can, so new people need an email invite or a join link (see
 * `signUpPermitted` in backend/auth.ts). Existing accounts are unaffected.
 *
 * Without email configured, a password sign-up does not prove the address,
 * so on such a server this only truly limits GitHub and Google sign-ups.
 */
export function signUpListMatches(email: string | undefined): boolean {
  const raw = process.env.SIGN_UP_EMAILS?.trim();
  if (!raw) return false;
  const entries = raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (entries.includes('*')) return true;
  if (!email) return false;
  const address = email.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf('@'));
  return entries.some((entry) => (entry.startsWith('@') ? entry === domain : entry === address));
}

/** Whether anyone can sign up without an invitation, given the right address. */
export function signUpListSet(): boolean {
  return Boolean(process.env.SIGN_UP_EMAILS?.trim());
}
