// Per-IP rate limiting for the public /api/* endpoints (P0, 2026-12-06).
//
// Two tiers, in order of preference:
//
// 1. SHARED LAYER — a KV namespace bound as RATE_LIMIT_KV. Counters
//    live outside any single isolate, so the limit holds across
//    instances (eventually consistent — a soft budget, which is the
//    right shape for abuse prevention). This tier only activates when
//    the binding exists; provisioning the namespace + binding is a
//    Cloudflare account step (see the P0 report), it is NOT faked here.
//
// 2. INTERIM FALLBACK — a per-isolate in-memory fixed window. This is
//    explicitly NOT a shared-layer control: each isolate counts on its
//    own, so the effective global limit is (limit × live isolates). It
//    only blunts naive single-source floods until tier 1 is bound.
//
// Limits are deliberately generous for a single-user tool: the goal is
// to stop bandwidth/quota abuse, never to throttle the owner.

export interface RateLimitKv {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
}

export interface RateLimitEnv {
  RATE_LIMIT_KV?: RateLimitKv;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the current window resets (for Retry-After). */
  retryAfterSec: number;
  tier: "kv" | "memory";
}

const WINDOW_SEC = 60;

const memoryWindows = new Map<string, { windowStart: number; count: number }>();

function memoryCheck(key: string, limit: number): RateLimitResult {
  const now = Date.now();
  const entry = memoryWindows.get(key);
  if (!entry || now - entry.windowStart >= WINDOW_SEC * 1000) {
    memoryWindows.set(key, { windowStart: now, count: 1 });
    // Opportunistic cleanup so the map cannot grow without bound.
    if (memoryWindows.size > 5000) {
      for (const [k, v] of memoryWindows) {
        if (now - v.windowStart >= WINDOW_SEC * 1000) memoryWindows.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0, tier: "memory" };
  }
  entry.count += 1;
  if (entry.count > limit) {
    return {
      allowed: false,
      retryAfterSec: Math.max(
        1,
        Math.ceil((entry.windowStart + WINDOW_SEC * 1000 - now) / 1000),
      ),
      tier: "memory",
    };
  }
  return { allowed: true, retryAfterSec: 0, tier: "memory" };
}

async function kvCheck(
  kv: RateLimitKv,
  key: string,
  limit: number,
): Promise<RateLimitResult> {
  const windowIndex = Math.floor(Date.now() / (WINDOW_SEC * 1000));
  const kvKey = `rl:${key}:${windowIndex}`;
  const raw = await kv.get(kvKey);
  const count = raw ? Number.parseInt(raw, 10) || 0 : 0;
  if (count >= limit) {
    const windowEnd = (windowIndex + 1) * WINDOW_SEC;
    return {
      allowed: false,
      retryAfterSec: Math.max(1, windowEnd - Math.floor(Date.now() / 1000)),
      tier: "kv",
    };
  }
  // expirationTtl must be >= 60 on KV; two windows of slack is plenty.
  await kv.put(kvKey, String(count + 1), { expirationTtl: WINDOW_SEC * 2 });
  return { allowed: true, retryAfterSec: 0, tier: "kv" };
}

/**
 * Check (and count) one request against the per-IP limit for a bucket
 * ("parse" | "image" | "video"). Never throws: a KV failure degrades to
 * the memory tier rather than taking the endpoint down.
 */
export async function checkRateLimit(
  env: RateLimitEnv | undefined,
  bucket: string,
  request: Request,
  limitPerMinute: number,
): Promise<RateLimitResult> {
  const ip =
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For") ??
    "unknown";
  const key = `${bucket}:${ip}`;
  if (env?.RATE_LIMIT_KV) {
    try {
      return await kvCheck(env.RATE_LIMIT_KV, key, limitPerMinute);
    } catch {
      // fall through to the memory tier
    }
  }
  return memoryCheck(key, limitPerMinute);
}

/** Friendly 429 in the shape each endpoint family already returns. */
export function rateLimitTextResponse(result: RateLimitResult): Response {
  return new Response("请求太频繁了，请稍等一分钟再试", {
    status: 429,
    headers: { "Retry-After": String(result.retryAfterSec || 60) },
  });
}

export function rateLimitJsonResponse(result: RateLimitResult): Response {
  return Response.json(
    { error: "请求太频繁了，请稍等一分钟再试" },
    {
      status: 429,
      headers: { "Retry-After": String(result.retryAfterSec || 60) },
    },
  );
}

/* ---- per-isolate concurrency guard for the parse pipeline ----
   Also NOT a shared-layer control (same caveat as tier 2 above): it
   caps how many upstream parse pipelines one isolate runs at once, so
   a burst cannot fan out unboundedly from a single instance. */

let parseInFlight = 0;
const PARSE_MAX_CONCURRENT = 4;

export function tryAcquireParseSlot(): boolean {
  if (parseInFlight >= PARSE_MAX_CONCURRENT) return false;
  parseInFlight += 1;
  return true;
}

export function releaseParseSlot(): void {
  parseInFlight = Math.max(0, parseInFlight - 1);
}
