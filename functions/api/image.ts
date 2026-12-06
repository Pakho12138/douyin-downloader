// GET /api/image?url=<encoded image URL>
// Proxies one image from Douyin's CDN:
// - douyinpic sends no CORS headers, so the browser cannot fetch these
//   images itself (needed for 显示 + 保存到本地);
// - JPEGs are passed through stripJpegIccProfile: 图文 screenshots keep
//   an Apple Display P3 ICC segment that some phone webviews refuse to
//   render (blank pages), and dropping it leaves the pixels untouched.
// Only Douyin-related CDN hosts are allowed — this is not an open proxy.
//
// Cost controls (P0, 2026-12-06): per-IP rate limit (see
// _lib/ratelimit.ts), a hard 10MB response cap enforced while
// streaming (an oversized body is aborted, never buffered whole), and
// the edge Cache API so repeat requests for the same URL are served
// from the cache instead of re-hitting the origin CDN.

import { stripJpegIccProfile, UA } from "../_lib/parse";
import {
  checkRateLimit,
  rateLimitTextResponse,
  type RateLimitEnv,
} from "../_lib/ratelimit";

interface PagesContext {
  request: Request;
  env?: RateLimitEnv;
}

const ALLOWED_HOST_SUFFIXES = [
  "douyinpic.com",
  "douyin.com",
  "iesdouyin.com",
  "amemv.com",
  "byteimg.com",
  "ibyteimg.com",
  "pstatp.com",
  "toutiaoimg.com",
  "bytecdn.cn",
];

/** Hard cap on one proxied image (covers / avatars / 图文 stills). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const RATE_LIMIT_PER_MINUTE = 120;

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

function edgeCache(): EdgeCache | null {
  try {
    const storage = caches as unknown as { default?: EdgeCache };
    return storage.default ?? null;
  } catch {
    return null;
  }
}

/** Read a body with a hard byte cap; returns null when the cap is hit. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  cap: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const target = new URL(context.request.url).searchParams.get("url");
  if (!target) {
    return new Response("missing url", { status: 400 });
  }
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return new Response("invalid url", { status: 400 });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return new Response("unsupported protocol", { status: 400 });
  }
  if (!isAllowedHost(parsed.hostname)) {
    return new Response("host not allowed", { status: 400 });
  }

  const limit = await checkRateLimit(
    context.env,
    "image",
    context.request,
    RATE_LIMIT_PER_MINUTE,
  );
  if (!limit.allowed) return rateLimitTextResponse(limit);

  // Repeat views of the same signed URL come from the edge cache, not
  // the origin CDN (the response already carries max-age=3600).
  const cache = edgeCache();
  const cacheKey = new Request(context.request.url, { method: "GET" });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      // cache is best-effort
    }
  }

  let res: Response;
  try {
    res = await fetch(parsed.toString(), {
      headers: { "User-Agent": UA, Referer: "https://www.douyin.com/" },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return new Response("upstream fetch failed", { status: 502 });
  }
  if (!res.ok) {
    return new Response(`upstream returned ${res.status}`, { status: 502 });
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) {
    return new Response("upstream is not an image", { status: 502 });
  }
  // Cheap pre-check before streaming a single byte.
  const declaredLength = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    return new Response("image too large", { status: 502 });
  }
  if (!res.body) {
    return new Response("empty image", { status: 502 });
  }
  const raw = await readCapped(res.body, MAX_IMAGE_BYTES);
  if (raw === null) {
    return new Response("image too large", { status: 502 });
  }
  if (raw.byteLength === 0) {
    return new Response("empty image", { status: 502 });
  }
  const bytes =
    contentType.includes("jpeg") || contentType.includes("jpg")
      ? stripJpegIccProfile(raw)
      : raw;

  const response = new Response(bytes, {
    headers: {
      "Content-Type": contentType,
      // Signed URLs are unique per parse; a short cache is enough and
      // keeps repeat views of a history record from re-hitting the CDN.
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
    },
  });
  if (cache) {
    try {
      await cache.put(cacheKey, response.clone());
    } catch {
      // cache is best-effort
    }
  }
  return response;
}

export function onRequest(): Response {
  return new Response("Method Not Allowed", { status: 405 });
}
