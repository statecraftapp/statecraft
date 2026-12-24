// Dynamic latest-Opus model resolver shared by the background worker and the
// Backend editor-chat proxy.
//
// Anthropic retired `-latest` string aliases on `POST /v1/messages`, so there
// is no literal `claude-opus-latest` model ID. Instead, `GET /v1/models` lists
// active models newest-first with `line: 'opus'` and capability flags
// (`thinking.types.adaptive`, `effort.medium`).
//
// Resolution order:
//   1. If `ANTHROPIC_MODEL` is set to a specific model ID, return it directly.
//   2. Otherwise query `GET /v1/models?lifecycle=active&limit=100` (cached per
//      API key fingerprint for 1 hour, with in-flight deduplication and a 5s
//      timeout) and pick the newest active Opus model compatible with adaptive
//      thinking and medium effort.
//   3. If no API key is present or `/v1/models` fails, fall back to
//      `DEFAULT_ANTHROPIC_MODEL` (`claude-opus-5-5`), reusing any previously
//      resolved model for that key on transient refresh failures.

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

export const LATEST_OPUS_CACHE_TTL_MS = 60 * 60 * 1000;
export const LATEST_OPUS_FAILURE_TTL_MS = 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 5_000;
const MAX_CACHE_ENTRIES = 128;

export interface AnthropicCapabilityFlag {
  supported?: boolean;
}

export interface AnthropicModelSummary {
  id?: unknown;
  created_at?: unknown;
  lifecycle?: unknown;
  line?: unknown;
  capabilities?: {
    effort?: {
      medium?: AnthropicCapabilityFlag | null;
    } | null;
    thinking?: {
      types?: {
        adaptive?: AnthropicCapabilityFlag | null;
      } | null;
    } | null;
  } | null;
}

/**
 * Returns an operator-pinned model ID from `env.ANTHROPIC_MODEL`, or `null`
 * when unset, blank, or set to `'latest'` / `'opus-latest'`.
 */
export function configuredAnthropicModelFrom(
  env?: Record<string, string | undefined>,
): string | null {
  const raw = env?.ANTHROPIC_MODEL?.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'latest' || lower === 'opus-latest') return null;
  return raw;
}

/**
 * Synchronous fallback helper: returns the operator-pinned model when set, or
 * `DEFAULT_ANTHROPIC_MODEL` (`claude-opus-5-5`).
 */
export function anthropicModelFrom(env?: Record<string, string | undefined>): string {
  return configuredAnthropicModelFrom(env) ?? DEFAULT_ANTHROPIC_MODEL;
}

function isCompatibleActiveOpus(entry: AnthropicModelSummary): entry is AnthropicModelSummary & { id: string } {
  if (typeof entry.id !== 'string' || entry.id.trim().length === 0) return false;
  if (entry.lifecycle !== undefined && entry.lifecycle !== 'active') return false;

  // Prefer the structured `line` field from `/v1/models`. Per Anthropic's SDK
  // contract, `line: null` means the model belongs to no line and must not be
  // inferred from `id`; only fall back to prefix matching when `line` is absent.
  if (entry.line !== undefined) {
    if (entry.line !== 'opus') return false;
  } else if (!/^claude-opus-\d/.test(entry.id.trim())) {
    return false;
  }

  const caps = entry.capabilities;
  if (caps && typeof caps === 'object') {
    if (caps.thinking?.types?.adaptive?.supported === false) return false;
    if (caps.effort?.medium?.supported === false) return false;
  }
  return true;
}

/**
 * Picks the newest active, compatible Opus model ID from a `/v1/models` list,
 * falling back to `DEFAULT_ANTHROPIC_MODEL` when none matches.
 */
export function pickLatestOpusModel(models: readonly unknown[]): string {
  const candidates: Array<{ id: string; createdMs: number | null; index: number }> = [];
  for (let i = 0; i < models.length; i++) {
    const raw = models[i];
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as AnthropicModelSummary;
    if (!isCompatibleActiveOpus(entry)) continue;
    const parsed =
      typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : Number.NaN;
    candidates.push({
      id: entry.id.trim(),
      createdMs: Number.isFinite(parsed) ? parsed : null,
      index: i,
    });
  }
  if (candidates.length === 0) return DEFAULT_ANTHROPIC_MODEL;

  candidates.sort((a, b) => {
    if (a.createdMs !== null && b.createdMs !== null && a.createdMs !== b.createdMs) {
      return b.createdMs - a.createdMs;
    }
    return a.index - b.index;
  });
  return candidates[0].id;
}

/** 64-bit FNV-1a fingerprint so raw API keys are not stored as long-lived Map keys. */
function keyFingerprint(apiKey: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < apiKey.length; i++) {
    h ^= BigInt(apiKey.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return `${apiKey.length}:${h.toString(16).padStart(16, '0')}`;
}

export interface LatestOpusResolverOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  failureTtlMs?: number;
  maxEntries?: number;
}

export function createLatestOpusResolver(options: LatestOpusResolverOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? LATEST_OPUS_CACHE_TTL_MS;
  const failureTtlMs = options.failureTtlMs ?? LATEST_OPUS_FAILURE_TTL_MS;
  const maxEntries = options.maxEntries ?? MAX_CACHE_ENTRIES;

  const cache = new Map<string, { model: string; expiresAt: number }>();
  const inFlight = new Map<string, Promise<string>>();

  const remember = (fp: string, model: string, durationMs: number) => {
    if (cache.has(fp)) cache.delete(fp);
    while (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(fp, { model, expiresAt: now() + durationMs });
  };

  return async function resolveModel(args: {
    apiKey?: string | null;
    env?: Record<string, string | undefined>;
  }): Promise<string> {
    const pinned = configuredAnthropicModelFrom(args.env);
    if (pinned) return pinned;

    const trimmedKey = args.apiKey?.trim();
    if (!trimmedKey) return DEFAULT_ANTHROPIC_MODEL;

    const fp = keyFingerprint(trimmedKey);
    const cached = cache.get(fp);
    if (cached && now() < cached.expiresAt) {
      return cached.model;
    }

    const active = inFlight.get(fp);
    if (active) return active;

    const previousModel = cached?.model;
    const task = (async () => {
      try {
        const res = await fetchImpl('https://api.anthropic.com/v1/models?lifecycle=active&limit=100', {
          method: 'GET',
          headers: {
            'x-api-key': trimmedKey,
            'anthropic-version': '2023-06-01',
          },
          signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
          const fallback = previousModel ?? DEFAULT_ANTHROPIC_MODEL;
          remember(fp, fallback, failureTtlMs);
          return fallback;
        }
        const body = (await res.json()) as { data?: unknown };
        const list = Array.isArray(body?.data) ? body.data : [];
        const picked = pickLatestOpusModel(list);
        remember(fp, picked, ttlMs);
        return picked;
      } catch {
        const fallback = previousModel ?? DEFAULT_ANTHROPIC_MODEL;
        remember(fp, fallback, failureTtlMs);
        return fallback;
      } finally {
        inFlight.delete(fp);
      }
    })();

    inFlight.set(fp, task);
    return task;
  };
}

export const resolveAnthropicModel = createLatestOpusResolver();
