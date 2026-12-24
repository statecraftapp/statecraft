// Editor-origin + link/banner helpers shared by the outbound publish tools
// (proposal issue, export PR). The banner is prepended server-side so the link
// back to the prototype never depends on the model emitting it — a hijacked
// agent can't suppress or forge it.

const DEFAULT_APP_URL = 'http://editor.localhost:6310';

// Editor SPA origin. Read `process.env` directly (not via the strict
// `config.ts` loader, which throws on missing *required* vars) — this one is
// optional-with-default. The default is the one-machine stack's editor; a team
// server sets STATECRAFT_APP_URL. Mirrors
// `backend/lib/appUrl.ts`.
export function appBaseUrl(): string {
  return (process.env.STATECRAFT_APP_URL ?? DEFAULT_APP_URL).replace(/\/$/, '');
}

// Canonical editor deep-link: `${base}/w/${workspaceId}/p/${projectId}`.
// Matches the shape at `backend/email.ts` (workspaceId + projectId are Backend
// ids, both already on the run row — no join needed).
export function buildProjectUrl(workspaceId: string, projectId: string): string {
  return `${appBaseUrl()}/w/${workspaceId}/p/${projectId}`;
}

// A collective component handoff (issue #164) spans N component projects, so
// the banner's "open in the editor" link points at the design system they all
// belong to — the page the pending edits are listed on — rather than arbitrarily
// picking one of them.
export function buildDesignSystemUrl(workspaceId: string, designSystemId: string): string {
  return `${appBaseUrl()}/w/${workspaceId}/design-systems/${designSystemId}`;
}

const BANNER_START = '<!-- statecraft:banner:start -->';
const BANNER_END = '<!-- statecraft:banner:end -->';

// Collapse whitespace and hard-truncate a first-party (project owner) string so
// it can't break the blockquote layout or dominate the banner.
function oneLine(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const flat = s.replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// The compact "context banner" prepended to a generated issue/PR body.
//
// `withSentinels` (default true) brackets the banner in HTML-comment sentinels
// so `prependStatecraftBanner` can strip a prior copy and re-add a fresh one.
// Those comments are **invisible on GitHub** (issues + PRs) but render as
// literal text in other tools (Linear, Notion, …), so non-GitHub destinations
// pass `false` for a clean banner. The strip is only belt-and-braces anyway —
// the model never emits the banner — so dropping the sentinels loses nothing.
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

// Prepend `banner`. When `withSentinels` (default true), first remove any prior
// sentinel-delimited banner so a re-published body never carries two. (In
// practice a GitHub PATCH replaces the whole body with the model's fresh,
// banner-free text — this is belt-and-braces for the pathological case where a
// body already carries the sentinel block.) Sentinel-free callers just prepend.
export function prependStatecraftBanner(body: string, banner: string, withSentinels = true): string {
  if (!withSentinels) return banner + body;
  const stripped = body.replace(
    new RegExp(`${BANNER_START}[\\s\\S]*?${BANNER_END}\\n*`),
    '',
  );
  return banner + stripped;
}
