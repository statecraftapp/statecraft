import { RateLimiter, HOUR, DAY } from '../server/runtime/rateLimiter';
import { components } from './_generated/api';
import type { MutationCtx, ActionCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { throwAppError } from './lib/appErrors';
import {
  commentNotifyLimits,
  imageUploadLimits,
  type RateLimitSettings,
} from './lib/operatorLimits';

/**
 * Two things a team-server member can do on another member's behalf:
 *
 * - Comment-notification email bounds how much mail the server sends for a
 *   user.
 * - Canvas image uploads bound how much disk one user can fill. With the
 *   10 MB per-file cap in `projectImages.ts`, 300 a day is at most 3 GB.
 *
 * The operator sets the numbers (`lib/operatorLimits.ts`), so each call passes
 * its bucket's config. Local mode has no limits.
 *
 * Two buckets each, because the rate-limiter component checks one bucket at a
 * time and each needs a burst cap and a daily cap.
 */
export const rateLimiter = new RateLimiter(components.rateLimiter);

export type LimiterCtx = MutationCtx | ActionCtx;

type Prefix = 'commentNotify' | 'imageUpload';

/** The first bucket the user is over, or `null` when they are under both. */
async function firstFullBucket(
  ctx: LimiterCtx,
  userId: Id<'users'>,
  prefix: Prefix,
  limits: RateLimitSettings,
): Promise<{ name: string; limit: number } | null> {
  const buckets = [
    { name: `${prefix}PerHour`, limit: limits.perHour, period: HOUR },
    { name: `${prefix}PerDay`, limit: limits.perDay, period: DAY },
  ];
  for (const { name, limit, period } of buckets) {
    const { ok } = await rateLimiter.limit(ctx, name, {
      key: userId,
      config: { kind: 'token bucket', rate: limit, period, capacity: limit },
    });
    if (!ok) return { name, limit };
  }
  return null;
}

/**
 * Whether this comment may send notifications. `false` when the author is
 * over either bucket. The comment is saved either way. Always `true` in Local
 * mode.
 */
export async function commentNotifyAllowed(ctx: LimiterCtx, userId: Id<'users'>): Promise<boolean> {
  const limits = commentNotifyLimits();
  if (!limits) return true;
  return (await firstFullBucket(ctx, userId, 'commentNotify', limits)) === null;
}

/**
 * Throws `RATE_LIMIT` (resource `image`) when the user is over either bucket.
 * The error carries the bucket name as `hint` and its size as `limit`, so the
 * editor can say what the limit is. Does nothing in Local mode.
 */
export async function limitImageUpload(ctx: LimiterCtx, userId: Id<'users'>) {
  const limits = imageUploadLimits();
  if (!limits) return;
  const full = await firstFullBucket(ctx, userId, 'imageUpload', limits);
  if (full) throwAppError('RATE_LIMIT', { resource: 'image', hint: full.name, limit: full.limit });
}
