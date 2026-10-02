/**
 * Phase 3.17 — process-local rate limiting.
 *
 * Token bucket per (authenticated user, endpoint). Bounded in-memory Map
 * with idle eviction. Not distributed; if the Next.js server is ever
 * horizontally scaled, this limiter partitions by process.
 *
 * Bounded state:
 *   - Buckets are removed if idle for > BUCKET_TTL_MS.
 *   - Cleanup timer runs on a long interval and is unref'd so it never
 *     prevents the Next.js process from exiting.
 */

export interface RateLimitConfig {
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterSeconds?: number;
}

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

const buckets = new Map<string, Bucket>();
const BUCKET_TTL_MS = 10 * 60_000;
const CLEANUP_INTERVAL_MS = 60_000;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    const stale: string[] = [];
    buckets.forEach((bucket, key) => {
      if (now - bucket.lastRefillMs > BUCKET_TTL_MS) {
        stale.push(key);
      }
    });
    for (let i = 0; i < stale.length; i++) {
      buckets.delete(stale[i]);
    }
  }, CLEANUP_INTERVAL_MS);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }
}

/**
 * Token-bucket check. Allowed responses decrement by 1 token; refill is
 * continuous at (limit / windowMs) per millisecond. Burst up to `limit`.
 *
 * `identity` should be a trusted authenticated identity (e.g. Supabase
 * user id) — never a client-supplied value from request body/query.
 */
export function checkRateLimit(
  identity: string,
  endpoint: string,
  config: RateLimitConfig
): RateLimitResult {
  ensureCleanupTimer();

  const key = identity + ':' + endpoint;
  const now = Date.now();
  const refillPerMs = config.limit / config.windowMs;

  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { tokens: config.limit, lastRefillMs: now };
    buckets.set(key, bucket);
  } else {
    const elapsed = now - bucket.lastRefillMs;
    bucket.tokens = Math.min(config.limit, bucket.tokens + elapsed * refillPerMs);
    bucket.lastRefillMs = now;
  }

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return {
      allowed: true,
      remaining: Math.floor(bucket.tokens),
      limit: config.limit,
    };
  }

  const deficit = 1 - bucket.tokens;
  const retryAfterSeconds = Math.max(1, Math.ceil(deficit / refillPerMs / 1000));
  return {
    allowed: false,
    remaining: 0,
    limit: config.limit,
    retryAfterSeconds,
  };
}

function parsePositiveInt(v: string | undefined, def: number): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.floor(n);
}

export function getTaskCreateLimit(): RateLimitConfig {
  return {
    limit: parsePositiveInt(process.env.RATE_LIMIT_TASKS_PER_WINDOW, 20),
    windowMs: parsePositiveInt(process.env.RATE_LIMIT_TASKS_WINDOW_SECONDS, 60) * 1000,
  };
}

export function getResearchCreateLimit(): RateLimitConfig {
  return {
    limit: parsePositiveInt(process.env.RATE_LIMIT_RESEARCH_PER_WINDOW, 10),
    windowMs: parsePositiveInt(process.env.RATE_LIMIT_RESEARCH_WINDOW_SECONDS, 60) * 1000,
  };
}

export function getCancelLimit(): RateLimitConfig {
  return {
    limit: parsePositiveInt(process.env.RATE_LIMIT_CANCEL_PER_WINDOW, 30),
    windowMs: parsePositiveInt(process.env.RATE_LIMIT_CANCEL_WINDOW_SECONDS, 60) * 1000,
  };
}

export function getTaskGetLimit(): RateLimitConfig {
  return {
    limit: parsePositiveInt(process.env.RATE_LIMIT_GET_TASK_PER_WINDOW, 120),
    windowMs: parsePositiveInt(process.env.RATE_LIMIT_GET_TASK_WINDOW_SECONDS, 60) * 1000,
  };
}

export function getActiveTaskLimit(): number {
  return parsePositiveInt(process.env.MAX_ACTIVE_TASKS_PER_ORGANIZATION, 10);
}

export function buildRateLimitedResponse(result: RateLimitResult): Response {
  const retryAfter = Math.max(1, result.retryAfterSeconds ?? 1);
  return Response.json(
    {
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests. Please slow down.',
      },
    },
    {
      status: 429,
      headers: { 'Retry-After': String(retryAfter) },
    }
  );
}

export function getAgentRunLimit(): RateLimitConfig {
  return {
    limit: parsePositiveInt(process.env.RATE_LIMIT_AGENT_RUN_PER_WINDOW, 5),
    windowMs:
      parsePositiveInt(process.env.RATE_LIMIT_AGENT_RUN_WINDOW_SECONDS, 60) * 1000,
  };
}
