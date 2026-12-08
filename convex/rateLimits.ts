import { RateLimiter, HOUR, DAY } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import type { MutationCtx, ActionCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { throwAppError } from './lib/appErrors';

/**
 * Two things a team-server member can do on another member's behalf:
 *
 * - Comment-notification email bounds how much mail the server sends for a
 *   user.
 * - Canvas image uploads bound how much disk one user can fill. With the
 *   10 MB per-file cap in `projectImages.ts`, 300 a day is at most 3 GB.
 *
 * Two buckets each, because the rate-limiter component checks one bucket at a
 * time and each needs a burst cap and a daily cap.
 */
export const rateLimiter = new RateLimiter(components.rateLimiter, {
  commentNotifyPerHour: { kind: 'token bucket', rate: 60, period: HOUR, capacity: 60 },
  commentNotifyPerDay: { kind: 'token bucket', rate: 300, period: DAY, capacity: 300 },
  imageUploadPerHour: { kind: 'token bucket', rate: 60, period: HOUR, capacity: 60 },
  imageUploadPerDay: { kind: 'token bucket', rate: 300, period: DAY, capacity: 300 },
});

export type LimiterCtx = MutationCtx | ActionCtx;

export async function limitCommentNotify(ctx: LimiterCtx, userId: Id<'users'>) {
  await rateLimiter.limit(ctx, 'commentNotifyPerHour', { key: userId, throws: true });
  await rateLimiter.limit(ctx, 'commentNotifyPerDay', { key: userId, throws: true });
}

/** Throws `RATE_LIMIT` (resource `image`) when the user is over either bucket. */
export async function limitImageUpload(ctx: LimiterCtx, userId: Id<'users'>) {
  for (const name of ['imageUploadPerHour', 'imageUploadPerDay'] as const) {
    const { ok } = await rateLimiter.limit(ctx, name, { key: userId });
    if (!ok) throwAppError('RATE_LIMIT', { resource: 'image', hint: name });
  }
}
