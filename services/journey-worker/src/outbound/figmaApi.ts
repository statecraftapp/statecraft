// Figma REST client for the worker. Mirrors the shape of `outbound/githubApi.ts`
// (a small bearer-auth fetch wrapper + typed error + status classifier). The
// worker can't import from `backend/`, so the URL-parsing here duplicates
// `backend/figmaImports.ts:parseFigmaUrl` — keep them in sync.
//
// Auth is fetched per-run from `figma.getFigmaTokenForRun`: an OAuth access
// token goes in `Authorization: Bearer`, a personal access token in
// `X-Figma-Token`. Mirrors `backend/lib/figma.ts:figmaAuthHeaders`.

const BASE = 'https://api.figma.com/v1';

export interface FigmaAuth {
  token: string;
  kind: 'oauth' | 'pat';
}

export function figmaAuthHeaders(auth: FigmaAuth): Record<string, string> {
  return auth.kind === 'pat' ? { 'x-figma-token': auth.token } : { authorization: `Bearer ${auth.token}` };
}

export class FigmaApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
  ) {
    super(message);
    this.name = 'FigmaApiError';
  }
}

export type FigmaErrorCode = 'forbidden' | 'not_found' | 'rate_limited' | 'too_large' | 'unknown';

export function classifyFigmaError(err: unknown): { code: FigmaErrorCode; message: string } {
  if (err instanceof FigmaApiError) {
    if (err.status === 401 || err.status === 403) {
      return {
        code: 'forbidden',
        message:
          'Figma denied access to this file. Reconnect Figma under Account → Integrations, and check the file is shared with that account. A personal access token also needs the file content read scope.',
      };
    }
    if (err.status === 404) return { code: 'not_found', message: 'That Figma file could not be found.' };
    if (err.status === 429) {
      return { code: 'rate_limited', message: 'Figma rate-limited the request. Try again in a minute.' };
    }
    if (err.status === 400) return { code: 'too_large', message: err.message };
  }
  return { code: 'unknown', message: err instanceof Error ? err.message : String(err) };
}

async function figmaFetch(url: string, token: FigmaAuth): Promise<unknown> {
  const res = await fetch(url, { headers: figmaAuthHeaders(token) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new FigmaApiError(
      `Figma ${res.status} ${res.statusText} on GET ${url}: ${text.slice(0, 300)}`,
      res.status,
      url,
    );
  }
  return res.json().catch(() => null);
}

// Parse a pasted Figma URL (or bare key) → file key + optional node id. Accepts
// `/file/:key` and `/design/:key`, normalizes `node-id` hyphen→colon. Mirrors
// backend/figmaImports.ts:parseFigmaUrl.
export function parseFigmaUrl(raw: string): { fileKey: string; nodeId?: string } | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^[A-Za-z0-9]{10,128}$/.test(s)) return { fileKey: s };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/.test(url.hostname)) return null;
  const m = url.pathname.match(/\/(?:file|design)\/([A-Za-z0-9]+)/);
  if (!m) return null;
  const rawNode = url.searchParams.get('node-id') ?? undefined;
  return { fileKey: m[1], nodeId: rawNode ? rawNode.replace(/-/, ':') : undefined };
}

// Raw Figma node — loosely typed; `normalizeNode.ts` projects it down.
export interface RawFigmaNode {
  id: string;
  name: string;
  type: string;
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number };
  children?: RawFigmaNode[];
  // Everything else (fills, strokes, style, characters, …) is read structurally
  // by the normalizer via index access, so we keep this open.
  [key: string]: unknown;
}

export interface FigmaFileMeta {
  // The file's name as it appears in the Figma editor. Empty string when Figma
  // omits it — deliberately NOT a friendly placeholder: `figmaFileName` feeds
  // the project name, and a placeholder that looks like a real name sails past
  // every downstream `|| 'Figma import'` fallback (which is exactly how imports
  // ended up called "Figma file").
  name: string;
  document: RawFigmaNode;
}

// GET /v1/files/:key — optionally depth-limited. `depth=1` returns pages + their
// immediate frame children only (cheap enumeration); omit for a full tree.
export async function fetchFile(
  fileKey: string,
  token: FigmaAuth,
  opts?: { depth?: number },
): Promise<FigmaFileMeta> {
  const u = new URL(`${BASE}/files/${encodeURIComponent(fileKey)}`);
  if (opts?.depth !== undefined) u.searchParams.set('depth', String(opts.depth));
  const json = (await figmaFetch(u.toString(), token)) as { name?: string; document?: RawFigmaNode };
  return {
    name: (json?.name ?? '').trim(),
    document: json?.document ?? ({ id: '0:0', name: 'root', type: 'DOCUMENT' } as RawFigmaNode),
  };
}

// GET /v1/files/:key/nodes?ids=… — a specific node subtree (full depth by
// default, or depth-limited). Returns the requested nodes keyed by id.
//
// The response envelope also carries the **file's** name (a required property of
// `GetFileNodesResponse` in Figma's OpenAPI spec), which is why a node-scoped
// import doesn't need a second `GET /v1/files/:key` just to learn what the file
// is called. Hand it back rather than throwing it away.
export async function fetchNodes(
  fileKey: string,
  ids: string[],
  token: FigmaAuth,
  opts?: { depth?: number },
): Promise<{ fileName: string; nodes: Record<string, RawFigmaNode> }> {
  const u = new URL(`${BASE}/files/${encodeURIComponent(fileKey)}/nodes`);
  u.searchParams.set('ids', ids.join(','));
  if (opts?.depth !== undefined) u.searchParams.set('depth', String(opts.depth));
  const json = (await figmaFetch(u.toString(), token)) as {
    name?: string;
    nodes?: Record<string, { document?: RawFigmaNode }>;
  };
  const out: Record<string, RawFigmaNode> = {};
  for (const [id, entry] of Object.entries(json?.nodes ?? {})) {
    if (entry?.document) out[id] = entry.document;
  }
  return { fileName: (json?.name ?? '').trim(), nodes: out };
}

// GET /v1/images/:key?ids=…&format=png — batched render of many frames in one
// call. Returns a map of node id → short-lived PNG URL (may be null if a node
// failed to render).
export async function fetchImages(
  fileKey: string,
  ids: string[],
  token: FigmaAuth,
  opts?: { scale?: number },
): Promise<Record<string, string | null>> {
  if (ids.length === 0) return {};
  const u = new URL(`${BASE}/images/${encodeURIComponent(fileKey)}`);
  u.searchParams.set('ids', ids.join(','));
  u.searchParams.set('format', 'png');
  u.searchParams.set('scale', String(opts?.scale ?? 2));
  const json = (await figmaFetch(u.toString(), token)) as { images?: Record<string, string | null> };
  return json?.images ?? {};
}
