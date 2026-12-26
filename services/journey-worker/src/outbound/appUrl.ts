// Editor origin and banner helpers for outbound publish tools (proposal issue, export PR).
// The banner is prepended server-side so the prototype link doesn't rely on model output.

const DEFAULT_APP_URL = 'http://editor.localhost:6310';

// Read process.env directly since STATECRAFT_APP_URL is optional with a local default.
// Mirrors backend/lib/appUrl.ts.
export function appBaseUrl(): string {
  return (process.env.STATECRAFT_APP_URL ?? DEFAULT_APP_URL).replace(/\/$/, '');
}

// Matches the editor deep-link shape in backend/email.ts.
export function buildProjectUrl(workspaceId: string, projectId: string): string {
  return `${appBaseUrl()}/w/${workspaceId}/p/${projectId}`;
}

// Collective component handoffs span multiple component projects, so link to their design system page.
export function buildDesignSystemUrl(workspaceId: string, designSystemId: string): string {
  return `${appBaseUrl()}/w/${workspaceId}/design-systems/${designSystemId}`;
}

const BANNER_START = '<!-- statecraft:banner:start -->';
const BANNER_END = '<!-- statecraft:banner:end -->';

// Collapse whitespace and truncate so the string fits cleanly inside a blockquote.
function oneLine(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const flat = s.replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// Build the context banner prepended to a generated issue or PR body.
// Pass withSentinels=false for non-GitHub destinations (e.g. Linear, Notion)
// where HTML comments render as literal text.
export function buildStatecraftBanner(
  opts: {
    url: string;
    name?: string;
    goal?: string;
  },
  withSentinels = true,
): string {
  const name = oneLine(opts.name, 120);
  const goal = oneLine(opts.goal, 280);
  const heading = name
    ? `> **Statecraft prototype — ${name}** · [Open in the editor ↗](${opts.url})`
    : `> **Statecraft prototype** · [Open in the editor ↗](${opts.url})`;
  const goalLine = goal ? `\n>\n> ${goal}` : '';
  const core = `${heading}${goalLine}\n\n`;
  return withSentinels ? `${BANNER_START}\n${heading}${goalLine}\n${BANNER_END}\n\n` : core;
}

// Prepend banner, stripping any prior sentinel-delimited banner when withSentinels is true.
export function prependStatecraftBanner(body: string, banner: string, withSentinels = true): string {
  if (!withSentinels) return banner + body;
  const stripped = body.replace(
    new RegExp(`${BANNER_START}[\\s\\S]*?${BANNER_END}\\n*`),
    '',
  );
  return banner + stripped;
}
