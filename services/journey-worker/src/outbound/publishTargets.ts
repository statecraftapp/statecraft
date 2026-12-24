// Pluggable publish target for the outbound proposal agent (issue #208 → the
// "broaden destinations" work). The agent always produces the SAME artifact —
// a { title, body } Markdown implementation plan — and the target decides where
// it lands. Slicing publish here (not inside the tool) is what lets the same
// loop, project readout, repo grounding, and Markdown document serve every
// destination:
//
//   - github-issue : POST (or PATCH, on refinement) a GitHub issue.
//   - markdown     : no external system — the plan is stored on the run row
//                    (planTitle/planMarkdown) for the run view's copy/download.
//
// Native connectors (Linear/Notion/Atlassian) slot in as new factories that
// resolve their own credential and call the provider API; the tool contract
// (`publish({ title, body }) → { url?, ref? }` + `classifyError`) stays fixed.

import type { IssueRef } from './githubApi.js';
import type { GitWriteApi } from './gitWriteApi.js';
import { markdownToNotionBlocks, type NotionBlock } from './notionBlocks.js';

export interface PublishOutcome {
  // Where the plan landed externally. Undefined for the markdown target (there
  // is no external system — the plan is persisted on the run row instead).
  url?: string;
  // Opaque external id (e.g. a GitHub issue number, a Linear issue id) as a
  // string. Undefined for the markdown target.
  ref?: string;
}

export interface PublishTarget {
  readonly kind: 'github-issue' | 'markdown' | 'linear' | 'notion';
  // Human label, threaded into the tool description + agent framing.
  readonly label: string;
  // Publish (or re-publish, on refinement) the finished plan.
  publish(args: { title: string; body: string }): Promise<PublishOutcome>;
  // Classify a publish() failure. `fatal` means retrying won't help, so the run
  // should fail with this message rather than let the agent loop on it.
  classifyError(err: unknown): { code: string; message: string; fatal: boolean };
}

// Thrown by publish() when the provider rejects the request in a way retrying
// won't fix (bad/expired token, deleted team). The tool marks the run fatal.
export class PublishFatalError extends Error {}

// The repo's issue tracker — GitHub issues or GitLab issues. One target, because
// "post a titled Markdown body to the tracker" is one operation; the two REST
// dialects part company inside `GitWriteApi`, not here.
//
// `issueState` is seeded from the run row and MUTATED on publish, so the
// processRun envelope can read the resulting coords back off it.
export function makeIssueTarget(args: {
  writeApi: GitWriteApi;
  issueState: { number?: number; url?: string };
}): PublishTarget {
  return {
    kind: 'github-issue',
    label: `${args.writeApi.hostLabel} issue`,
    async publish({ title, body }) {
      const ref: IssueRef = await args.writeApi.createOrUpdateIssue({
        issueNumber: args.issueState.number,
        title,
        body,
      });
      args.issueState.number = ref.number;
      args.issueState.url = ref.url;
      return { url: ref.url, ref: String(ref.number) };
    },
    classifyError(err) {
      const c = args.writeApi.classifyError(err, 'issue');
      // A 403/401 means the credential can't write issues — retrying won't help.
      return { code: c.code, message: c.message, fatal: c.code === 'forbidden_needs_write' };
    },
  };
}

// Markdown: no external write. The plan is persisted on the run row by the tool
// (planTitle/planMarkdown) the same as every other target, so there's nothing
// to do here — publish just confirms success.
export function makeMarkdownTarget(): PublishTarget {
  return {
    kind: 'markdown',
    label: 'copyable Markdown',
    async publish() {
      return {};
    },
    classifyError(err) {
      return { code: 'unknown', message: err instanceof Error ? err.message : String(err), fatal: false };
    },
  };
}

// -- Linear (native connector) ------------------------------------------------
// Linear's `description` field takes Markdown directly, so there's no content
// conversion — the plan body goes straight in. Create on first publish; update
// the SAME issue by id on refinement.

const LINEAR_API = 'https://api.linear.app/graphql';

interface LinearIssue {
  id: string;
  url: string;
}
interface LinearData {
  issueCreate?: { success: boolean; issue?: LinearIssue };
  issueUpdate?: { success: boolean; issue?: LinearIssue };
}

async function linearGraphql(
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<LinearData> {
  const res = await fetch(LINEAR_API, {
    method: 'POST',
    headers: { authorization: token, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json().catch(() => null)) as
    | { data?: LinearData; errors?: Array<{ message?: string }> }
    | null;
  // A 401/403 (or an auth-shaped GraphQL error) means the stored token is
  // bad/expired — retrying won't help, so surface a reconnect message.
  if (res.status === 401 || res.status === 403) {
    throw new PublishFatalError(
      'Linear rejected the request — reconnect Linear on the Integrations page and retry.',
    );
  }
  if (!res.ok || !json || json.errors || !json.data) {
    const msg = json?.errors?.[0]?.message ?? `Linear API error (HTTP ${res.status})`;
    throw new Error(`Linear: ${msg}`);
  }
  return json.data;
}

export function makeLinearTarget(args: { token: string; teamId: string; priorRef?: string }): PublishTarget {
  return {
    kind: 'linear',
    label: 'Linear issue',
    async publish({ title, body }) {
      if (args.priorRef) {
        const data = await linearGraphql(
          args.token,
          'mutation($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success issue{id url}}}',
          { id: args.priorRef, input: { title, description: body } },
        );
        const issue = data.issueUpdate?.issue;
        if (!data.issueUpdate?.success || !issue) throw new Error('Linear issueUpdate did not succeed.');
        return { url: issue.url, ref: issue.id };
      }
      const data = await linearGraphql(
        args.token,
        'mutation($input:IssueCreateInput!){issueCreate(input:$input){success issue{id url}}}',
        { input: { teamId: args.teamId, title, description: body } },
      );
      const issue = data.issueCreate?.issue;
      if (!data.issueCreate?.success || !issue) throw new Error('Linear issueCreate did not succeed.');
      return { url: issue.url, ref: issue.id };
    },
    classifyError(err) {
      if (err instanceof PublishFatalError) {
        return { code: 'linear_reconnect', message: err.message, fatal: true };
      }
      return { code: 'linear_error', message: err instanceof Error ? err.message : String(err), fatal: false };
    },
  };
}

// -- Notion (native connector) ------------------------------------------------
// Notion's API takes structured blocks, not Markdown, so the plan body is run
// through markdownToNotionBlocks. Create a sub-page under the chosen parent page
// on first publish; on refinement, keep the SAME page — update its title,
// archive its existing blocks, and re-append the fresh ones (Notion has no
// "replace page content" call). Both create + append cap at 100 blocks/request,
// so long plans are batched.

const NOTION_API = 'https://api.notion.com';
const NOTION_VERSION = '2026-03-11';
const NOTION_CHILD_LIMIT = 100;

interface NotionPage {
  id: string;
  url: string;
}
interface NotionChildren {
  results?: Array<{ id: string }>;
  has_more?: boolean;
  next_cursor?: string | null;
}

async function notionFetch<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${NOTION_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'notion-version': NOTION_VERSION,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 || res.status === 403) {
    throw new PublishFatalError(
      'Notion rejected the request — reconnect Notion on the Integrations page, or share the target page with the integration, then retry.',
    );
  }
  const json = (await res.json().catch(() => null)) as ({ message?: string } & T) | null;
  if (!res.ok) {
    const msg = json?.message ?? `Notion API error (HTTP ${res.status})`;
    if (res.status === 404) {
      throw new PublishFatalError(
        `Notion couldn't find the target page — make sure it's shared with the Statecraft integration, or pick another page. (${msg})`,
      );
    }
    throw new Error(`Notion: ${msg}`);
  }
  return json as T;
}

function notionTitleProp(title: string) {
  return { title: { title: [{ text: { content: title.slice(0, 2000) } }] } };
}

async function appendNotionBlocks(token: string, pageId: string, blocks: NotionBlock[]): Promise<void> {
  for (let i = 0; i < blocks.length; i += NOTION_CHILD_LIMIT) {
    await notionFetch('PATCH', `/v1/blocks/${pageId}/children`, token, {
      children: blocks.slice(i, i + NOTION_CHILD_LIMIT),
    });
  }
}

export function makeNotionTarget(args: {
  token: string;
  parentId: string;
  priorRef?: string;
  priorUrl?: string;
}): PublishTarget {
  return {
    kind: 'notion',
    label: 'Notion page',
    async publish({ title, body }) {
      const blocks = markdownToNotionBlocks(body);
      if (args.priorRef) {
        // Refinement: keep the same page. Update the title, archive existing
        // children, then re-append the fresh plan.
        await notionFetch('PATCH', `/v1/pages/${args.priorRef}`, args.token, {
          properties: notionTitleProp(title),
        });
        let cursor: string | undefined;
        do {
          const q = cursor
            ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}`
            : '?page_size=100';
          const page = await notionFetch<NotionChildren>('GET', `/v1/blocks/${args.priorRef}/children${q}`, args.token);
          for (const child of page.results ?? []) {
            await notionFetch('DELETE', `/v1/blocks/${child.id}`, args.token);
          }
          cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined;
        } while (cursor);
        await appendNotionBlocks(args.token, args.priorRef, blocks);
        return { url: args.priorUrl, ref: args.priorRef };
      }
      // First publish: create a sub-page (first 100 blocks inline, rest appended).
      const page = await notionFetch<NotionPage>('POST', '/v1/pages', args.token, {
        parent: { page_id: args.parentId },
        properties: notionTitleProp(title),
        children: blocks.slice(0, NOTION_CHILD_LIMIT),
      });
      await appendNotionBlocks(args.token, page.id, blocks.slice(NOTION_CHILD_LIMIT));
      return { url: page.url, ref: page.id };
    },
    classifyError(err) {
      if (err instanceof PublishFatalError) {
        return { code: 'notion_reconnect', message: err.message, fatal: true };
      }
      return { code: 'notion_error', message: err instanceof Error ? err.message : String(err), fatal: false };
    },
  };
}
