// MIT-licensed transactional SQLite token-bucket rate limiter.
// Drop-in replacement for `server/runtime/rateLimiter` used by `backend/rateLimits.ts`.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface TokenBucketConfig {
  kind: 'token bucket';
  rate: number;
  period: number;
  capacity?: number;
}

export interface FixedWindowConfig {
  kind: 'fixed window';
  rate: number;
  period: number;
  capacity?: number;
}

export type RateLimitConfig = TokenBucketConfig | FixedWindowConfig;

export interface RateLimitResult {
  ok: boolean;
  retryAfter?: number;
}

export const runtimeRateLimitSymbol = Symbol.for('statecraft.runtimeRateLimit');

export interface RateLimitRunner {
  consume(
    name: string,
    key: string,
    config: RateLimitConfig,
    count?: number,
  ): Promise<RateLimitResult>;
}

export class RateLimiter {
  constructor(_component?: unknown) {}

  async limit(
    ctx: unknown,
    name: string,
    opts: {
      key?: string;
      count?: number;
      config: RateLimitConfig;
    },
  ): Promise<RateLimitResult> {
    const runner = (ctx as Record<symbol, RateLimitRunner | undefined>)?.[
      runtimeRateLimitSymbol
    ];
    if (!runner) {
      throw new Error('RateLimiter invoked outside a Statecraft runtime context');
    }
    return runner.consume(
      name,
      opts.key ?? 'global',
      opts.config,
      opts.count ?? 1,
    );
  }
}
