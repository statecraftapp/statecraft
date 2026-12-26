// Figma REST client for the worker. URL parsing duplicates
// `backend/figmaImports.ts:parseFigmaUrl` (keep in sync), and auth headers
// mirror `backend/lib/figma.ts:figmaAuthHeaders`.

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

// Parse a Figma URL or bare key into fileKey and optional nodeId (hyphens
// normalized to colons). Keep in sync with backend/figmaImports.ts:parseFigmaUrl.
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

export interface RawFigmaNode {
  id: string;
  name: string;
  type: string;
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number };
  children?: RawFigmaNode[];
  [key: string]: unknown;
}

export interface FigmaFileMeta {
  // Empty string when omitted so downstream fallbacks trigger instead of
  // treating a placeholder as a real name.
  name: string;
  document: RawFigmaNode;
}

// GET /v1/files/:key. Pass depth=1 for page/frame enumeration; omit for the full tree.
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

// GET /v1/files/:key/nodes?ids=... Returns requested node subtrees keyed by ID
// along with the file name from the response envelope.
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

// GET /v1/images/:key?ids=...&format=png. Returns node ID -> PNG URL (or null if render failed).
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
