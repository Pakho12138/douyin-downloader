// GET /api/image?url=<encoded image URL>
// Proxies one image from Douyin's CDN:
// - douyinpic sends no CORS headers, so the browser cannot fetch these
//   images itself (needed for 显示 + 保存到本地);
// - JPEGs are passed through stripJpegIccProfile: 图文 screenshots keep
//   an Apple Display P3 ICC segment that some phone webviews refuse to
//   render (blank pages), and dropping it leaves the pixels untouched.
//
// Only HTTPS Douyin-related CDN hosts are allowed, including every
// redirect hop — this is not an open proxy. Cost controls: per-IP D1
// rate limit (media fails open to memory limiting if D1 is
// unavailable), a hard 10MiB actual-byte cap, and the edge Cache API.

import { fetchMediaUrl, validateMediaUrl } from "../_lib/media-url";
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

/** Hard cap on one proxied image (covers / avatars / 图文 stills). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const RATE_LIMIT_PER_MINUTE = 120;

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
  const target = validateMediaUrl(
    new URL(context.request.url).searchParams.get("url"),
    "image",
  );
  if (!target) {
    return new Response("invalid or unallowed url", { status: 400 });
  }

  const limit = await checkRateLimit(
    context.env,
    "image",
    context.request,
    RATE_LIMIT_PER_MINUTE,
    { failureMode: "open" },
  );
  if (!limit.allowed) return rateLimitTextResponse(limit);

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
    res = await fetchMediaUrl(target, "image", {
      headers: { "User-Agent": UA, Referer: "https://www.douyin.com/" },
      signal: AbortSignal.timeout(20_000),
      maxRedirects: 5,
    });
  } catch {
    return new Response("upstream fetch failed", { status: 502 });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return new Response(`upstream returned ${res.status}`, { status: 502 });
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) {
    await res.body?.cancel().catch(() => undefined);
    return new Response("upstream is not an image", { status: 502 });
  }
  const declaredLength = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    await res.body?.cancel().catch(() => undefined);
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
