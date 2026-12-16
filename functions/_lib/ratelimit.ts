// Shared cost controls for the public /api/* endpoints.
//
// Pages Functions cannot bind Cloudflare's Workers Rate Limiting API,
// and KV get -> +1 -> put loses counts under concurrency. Counters
// therefore live in D1 (RATE_LIMIT_DB), where one conditional upsert
// checks and increments atomically across isolates.
//
// Failure policy is explicit per endpoint:
// - parse fails closed: if the counter layer is unavailable, do not
//   fan out to upstream parsers;
// - media fails open to a per-isolate memory limiter: a counter outage
//   should not break playback/downloads that are already authorized by
//   host validation and byte budgets.
//
// KV remains bound separately for the media-signing secret; it is no
// longer used for rate counting.

export interface RateLimitKv {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface RateLimitDb {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown>;
}

export interface RateLimitEnv {
  RATE_LIMIT_KV?: RateLimitKv;
  RATE_LIMIT_DB?: RateLimitDb;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the current window resets (for Retry-After). */
  retryAfterSec: number;
  tier: "d1" | "memory" | "unavailable";
}

export interface RateLimitOptions {
  failureMode?: "closed" | "open";
}

const WINDOW_SEC = 60;
const COUNTER_TTL_SEC = 2 * 24 * 60 * 60;

let schemaReady: Promise<void> | null = null;
let lastCleanupAt = 0;

async function ensureSchema(db: RateLimitDb): Promise<void> {
  if (!schemaReady) {
    schemaReady = db
      .batch([
        db.prepare(
          `CREATE TABLE IF NOT EXISTS rate_counters (
             key TEXT PRIMARY KEY,
             count INTEGER NOT NULL,
             expires_at INTEGER NOT NULL
           )`,
        ),
        db.prepare(
          `CREATE INDEX IF NOT EXISTS idx_rate_counters_expires_at
             ON rate_counters(expires_at)`,
        ),
      ])
      .then(() => undefined)
      .catch((error) => {
        schemaReady = null;
        throw error;
      });
  }
  await schemaReady;
}

async function cleanupExpired(db: RateLimitDb): Promise<void> {
  const now = Date.now();
  if (now - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = now;
  try {
    await db
      .prepare(`DELETE FROM rate_counters WHERE expires_at < ?`)
      .bind(Math.floor(now / 1000))
      .run();
  } catch {
    // Cleanup is housekeeping; the counter check itself decides the
    // request outcome under the endpoint's failure policy.
  }
}

/**
 * Atomically consume one unit if the counter is below `limit`.
 * The WHERE clause is part of the same upsert, so concurrent requests
 * cannot all observe the same pre-increment count.
 */
async function consumeCounter(
  db: RateLimitDb,
  key: string,
  limit: number,
  expiresAtSec: number,
): Promise<boolean> {
  await ensureSchema(db);
  void cleanupExpired(db);
  const row = await db
    .prepare(
      `INSERT INTO rate_counters (key, count, expires_at)
       VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = count + 1,
         expires_at = excluded.expires_at
       WHERE rate_counters.count < ?
       RETURNING count`,
    )
    .bind(key, expiresAtSec, limit)
    .first<{ count: number }>();
  return row !== null;
}

const memoryWindows = new Map<string, { windowStart: number; count: number }>();

function memoryCheck(key: string, limit: number): RateLimitResult {
  const now = Date.now();
  const entry = memoryWindows.get(key);
  if (!entry || now - entry.windowStart >= WINDOW_SEC * 1000) {
    memoryWindows.set(key, { windowStart: now, count: 1 });
    if (memoryWindows.size > 5000) {
      for (const [k, v] of memoryWindows) {
        if (now - v.windowStart >= WINDOW_SEC * 1000) memoryWindows.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0, tier: "memory" };
  }
  if (entry.count >= limit) {
    return {
      allowed: false,
      retryAfterSec: Math.max(
        1,
        Math.ceil((entry.windowStart + WINDOW_SEC * 1000 - now) / 1000),
      ),
      tier: "memory",
    };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSec: 0, tier: "memory" };
}

async function hashIp(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(ip),
  );
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function clientIp(request: Request): string {
  return (
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

/**
 * Check (and count) one request against the per-IP limit for a bucket
 * ("parse" | "image" | "video"). Raw IPs are not stored; D1 keys carry
 * a truncated SHA-256 of the address.
 */
export async function checkRateLimit(
  env: RateLimitEnv | undefined,
  bucket: string,
  request: Request,
  limitPerMinute: number,
  options: RateLimitOptions = {},
): Promise<RateLimitResult> {
  const failureMode = options.failureMode ?? "open";
  const ipHash = await hashIp(clientIp(request));
  const windowIndex = Math.floor(Date.now() / (WINDOW_SEC * 1000));
  const key = `rl:${bucket}:${ipHash}:${windowIndex}`;
  const retryAfterSec = Math.max(
    1,
    (windowIndex + 1) * WINDOW_SEC - Math.floor(Date.now() / 1000),
  );

  if (env?.RATE_LIMIT_DB) {
    try {
      const allowed = await consumeCounter(
        env.RATE_LIMIT_DB,
        key,
        limitPerMinute,
        Math.floor(Date.now() / 1000) + COUNTER_TTL_SEC,
      );
      return {
        allowed,
        retryAfterSec: allowed ? 0 : retryAfterSec,
        tier: "d1",
      };
    } catch {
      if (failureMode === "closed") {
        return { allowed: false, retryAfterSec: 60, tier: "unavailable" };
      }
    }
  } else if (failureMode === "closed") {
    return { allowed: false, retryAfterSec: 60, tier: "unavailable" };
  }

  return memoryCheck(`${bucket}:${ipHash}`, limitPerMinute);
}

function beijingDateParts(now = new Date()): {
  dateKey: string;
  retryAfterSec: number;
} {
  const beijingNow = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const dateKey = beijingNow.toISOString().slice(0, 10);
  const nextMidnightBeijingAsUtc = Date.UTC(
    beijingNow.getUTCFullYear(),
    beijingNow.getUTCMonth(),
    beijingNow.getUTCDate() + 1,
  );
  const retryAfterSec = Math.max(
    1,
    Math.ceil((nextMidnightBeijingAsUtc - beijingNow.getTime()) / 1000),
  );
  return { dateKey, retryAfterSec };
}

/**
 * Site-wide daily budget for upstream parse attempts. This is the
 * backstop against distributed-IP abuse that per-IP limits cannot see.
 * It always fails closed.
 */
export async function checkDailyBudget(
  env: RateLimitEnv | undefined,
  bucket: string,
  limitPerDay: number,
): Promise<RateLimitResult> {
  const { dateKey, retryAfterSec } = beijingDateParts();
  if (!env?.RATE_LIMIT_DB) {
    return { allowed: false, retryAfterSec: 60, tier: "unavailable" };
  }
  try {
    const allowed = await consumeCounter(
      env.RATE_LIMIT_DB,
      `budget:${bucket}:${dateKey}`,
      limitPerDay,
      Math.floor(Date.now() / 1000) + COUNTER_TTL_SEC,
    );
    return {
      allowed,
      retryAfterSec: allowed ? 0 : retryAfterSec,
      tier: "d1",
    };
  } catch {
    return { allowed: false, retryAfterSec: 60, tier: "unavailable" };
  }
}

/** Friendly 429 in the shape each endpoint family already returns. */
export function rateLimitTextResponse(result: RateLimitResult): Response {
  return new Response("请求太频繁了，请稍等一分钟再试", {
    status: 429,
    headers: { "Retry-After": String(result.retryAfterSec || 60) },
  });
}

export function rateLimitJsonResponse(
  result: RateLimitResult,
  message = "请求太频繁了，请稍等一分钟再试",
): Response {
  return Response.json(
    { error: message },
    {
      status: 429,
      headers: { "Retry-After": String(result.retryAfterSec || 60) },
    },
  );
}

/* ---- per-isolate concurrency guard for the parse pipeline ----
   This caps how many upstream parse pipelines one isolate runs at
   once. The shared D1 rate/budget counters above are the global
   controls; this only prevents one instance fanning out unboundedly. */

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
