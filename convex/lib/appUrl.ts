import { throwAppError } from './appErrors';

// Editor SPA origin for building user-facing links (post-checkout redirects,
// billing deep-links in agent error messages, etc.).
//
// APP_URL has to be the editor origin (for example
// https://editor.statecraft.example.com), since these paths exist only in the
// editor SPA. In dev we fall back to the Convex site URL.
export function appUrl(): string {
  const url = process.env.APP_URL ?? process.env.CONVEX_SITE_URL;
  if (!url) throwAppError('PRECONDITION', { hint: 'app-url-missing' });
  return url.replace(/\/$/, '');
}
