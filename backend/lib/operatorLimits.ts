// Limits that protect a team server from one member using too much of it.
//
// A team server's operator sets them with environment variables. An unset or
// invalid value uses the default. Local mode (`LOCAL_SINGLE_USER=1`) has one
// person on their own machine, so none of these limits apply there.
//
// The file-count cap on a bundle is fixed: the list of files is stored on the
// design-system row, and Backend documents cannot exceed 1 MB.

type Env = Record<string, string | undefined>;

const MB = 1024 * 1024;

/** Most files one bundle can have. About 140 bytes of row per file. */
export const BUNDLE_MAX_ASSET_COUNT = 2000;

export type RateLimitSettings = { perHour: number; perDay: number };

export type BundleByteLimits = {
  /** Largest single-file JS bundle, or `null` for no cap. */
  jsMaxBytes: number | null;
  /** Largest CSS bundle, or `null` for no cap. */
  cssMaxBytes: number | null;
  /** Largest code-split bundle, all files together, or `null` for no cap. */
  totalMaxBytes: number | null;
};

export function isLocalMode(env: Env = process.env): boolean {
  return env.LOCAL_SINGLE_USER === '1';
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return n > 0 ? n : fallback;
}

/** Canvas image uploads per user. `null` in Local mode. */
export function imageUploadLimits(env: Env = process.env): RateLimitSettings | null {
  if (isLocalMode(env)) return null;
  return {
    perHour: positiveInt(env.STATECRAFT_IMAGE_UPLOADS_PER_HOUR, 60),
    perDay: positiveInt(env.STATECRAFT_IMAGE_UPLOADS_PER_DAY, 300),
  };
}

/** Comments per user that send notifications. `null` in Local mode. */
export function commentNotifyLimits(env: Env = process.env): RateLimitSettings | null {
  if (isLocalMode(env)) return null;
  return {
    perHour: positiveInt(env.STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR, 60),
    perDay: positiveInt(env.STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY, 300),
  };
}

/** Design-system bundle size caps. No caps in Local mode. */
export function bundleByteLimits(env: Env = process.env): BundleByteLimits {
  if (isLocalMode(env)) return { jsMaxBytes: null, cssMaxBytes: null, totalMaxBytes: null };
  return {
    jsMaxBytes: positiveInt(env.STATECRAFT_BUNDLE_JS_MAX_MB, 30) * MB,
    cssMaxBytes: positiveInt(env.STATECRAFT_BUNDLE_CSS_MAX_MB, 16) * MB,
    totalMaxBytes: positiveInt(env.STATECRAFT_BUNDLE_TOTAL_MAX_MB, 40) * MB,
  };
}

/**
 * Largest blob any bundle upload can store, or `null` when there is no cap.
 * One file of a code-split bundle can use the whole total cap.
 */
export function largestBundleBlobBytes(limits: BundleByteLimits): number | null {
  const caps = [limits.jsMaxBytes, limits.cssMaxBytes, limits.totalMaxBytes];
  if (caps.some((c) => c === null)) return null;
  return Math.max(...(caps as number[]));
}

/** `true` when `size` is over `cap`. A `null` cap is no cap. */
export function overCap(size: number, cap: number | null): boolean {
  return cap !== null && size > cap;
}

/** A cap in whole MB for messages. Only called once a size is over the cap. */
export function capMb(cap: number | null): number {
  return Math.round((cap ?? 0) / MB);
}
