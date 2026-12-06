// GET /api/video?url=<encoded video/music URL>
// Streams one media file from Douyin's CDN through this origin:
//
// - The video hosts the parsers return (douyinvod & friends) send NO
//   Access-Control-Allow-Origin header, so the browser's fetch() for
//   the in-page download rejects outright — that is why a freshly
//   parsed video still "download failed, link may have expired" in
//   the first Cloudflare version, which fetched the CDN directly and
//   had no fallback. (The Muse Space version knew this and relayed
//   every download through its server; this endpoint is that relay.)
// - The CDN also checks Referer; a pages.dev referer is not a
//   douyin.com one. Fetching server-side with a Douyin UA + Referer
//   sidesteps both problems, and the response streams straight
//   through — bytes are never buffered whole or chunked, so the
//   single-pass speed the client was tuned for is preserved.
// - The client's Range header is forwarded so the <video> preview
//   (which also plays through this proxy) can seek.
//
// Only Douyin-related CDN hosts are allowed — this is not an open proxy.
//
// Cost controls (P0, 2026-12-06): per-IP rate limit (see
// _lib/ratelimit.ts) and a tightened Range policy — a single range
// only, with its span clamped to MAX_RANGE_BYTES. Whole-file requests
// (no Range header) are the client's download path and stay untouched;
// the preview player's ranged requests simply come back in bounded
// chunks and it asks for the next one as playback/seeking proceeds.

import { UA } from "../_lib/parse";
import {
  checkRateLimit,
  rateLimitTextResponse,
} from "../_lib/ratelimit";
import { verifyVideoSignature, type SignEnv } from "../_lib/sign";

interface PagesContext {
  request: Request;
  env?: SignEnv;
}

/** Max bytes one ranged request may span (preview chunk budget). */
const MAX_RANGE_BYTES = 8 * 1024 * 1024;
const RATE_LIMIT_PER_MINUTE = 120;

/**
 * Validate / clamp a Range header. Returns the header value to forward
 * upstream, or null when the range is malformed or multi-part (the
 * caller answers 416). Open-ended and suffix ranges are kept; an
 * oversized explicit span is clamped, not rejected, so the preview
 * player keeps working chunk by chunk.
 */
function sanitizeRange(header: string): string | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (startRaw === "" && endRaw === "") return null;
  if (startRaw === "") {
    // Suffix range: last N bytes — clamp N to the chunk budget.
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    return `bytes=-${Math.min(suffix, MAX_RANGE_BYTES)}`;
  }
  const start = Number(startRaw);
  if (endRaw === "") return `bytes=${start}-`;
  const end = Number(endRaw);
  if (end < start) return null;
  const clampedEnd = Math.min(end, start + MAX_RANGE_BYTES - 1);
  return `bytes=${start}-${clampedEnd}`;
}

const ALLOWED_HOST_SUFFIXES = [
  "douyinvod.com",
  "douyin.com",
  "iesdouyin.com",
  "amemv.com",
  "snssdk.com",
  "douyinstatic.com",
  "byteimg.com",
  "ibyteimg.com",
  "pstatp.com",
  "toutiaoimg.com",
  "bytecdn.cn",
  "ibytedtos.com",
  "bytetos.com",
  // Live-photo clip URLs returned by the parser do NOT live on the
  // douyinvod hosts the main video uses — they come back on several
  // ByteDance CDN families, varying clip by clip within one post:
  // usergrowth (v3-chameleon.usergrowth.com.cn) and zjcdn
  // (v3-dy-o.zjcdn.com) both observed 2026-12-06. Every missing
  // family surfaces the same way: this relay answers 400, the
  // browser's direct fetch is CORS-blocked, and the user sees a
  // bogus "link expired" save failure for that clip only. When the
  // parser starts returning clips on a new CDN family, add its
  // registrable suffix here — do not loosen this to arbitrary hosts,
  // the allowlist is what keeps this endpoint from being an open
  // proxy (P0 cost control).
  "usergrowth.com.cn",
  "zjcdn.com",
];

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const requestUrl = new URL(context.request.url);
  const target = requestUrl.searchParams.get("url");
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

  const limit = await checkRateLimit(
    context.env,
    "video",
    context.request,
    RATE_LIMIT_PER_MINUTE,
  );
  if (!limit.allowed) return rateLimitTextResponse(limit);

  // Access gate (general fix, 2026-12-06 — see _lib/sign.ts): a
  // request carrying a signature is authorized by provenance — the
  // URL was issued by our own parser, so its host needs no allowlist
  // entry, whatever CDN family it sits on. A bad/expired signature
  // is refused as what it is (403), not disguised as an upstream
  // problem. Unsigned requests keep the legacy host allowlist below
  // for older cached clients.
  const sig = requestUrl.searchParams.get("sig");
  const exp = requestUrl.searchParams.get("exp");
  if (sig || exp) {
    const ok = await verifyVideoSignature(context.env, target, exp, sig);
    if (!ok) {
      return new Response("invalid or expired signature", { status: 403 });
    }
  } else if (!isAllowedHost(parsed.hostname)) {
    return new Response("host not allowed for unsigned requests", {
      status: 400,
    });
  }

  const upstreamHeaders: Record<string, string> = {
    "User-Agent": UA,
    Referer: "https://www.douyin.com/",
  };
  const range = context.request.headers.get("Range");
  if (range) {
    const sanitized = sanitizeRange(range);
    if (sanitized === null) {
      return new Response("invalid range", {
        status: 416,
        headers: { "Content-Range": "bytes */*" },
      });
    }
    upstreamHeaders["Range"] = sanitized;
  }

  let res: Response;
  try {
    // No AbortSignal timeout here on purpose: the signal stays attached
    // to the streamed body, and a fixed deadline could cut a large
    // download mid-stream on a slow connection.
    res = await fetch(parsed.toString(), {
      headers: upstreamHeaders,
    });
  } catch {
    return new Response("upstream fetch failed", { status: 502 });
  }
  if (!res.ok && res.status !== 206) {
    return new Response(`upstream returned ${res.status}`, { status: 502 });
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (
    !contentType.startsWith("video/") &&
    !contentType.startsWith("audio/") &&
    !contentType.includes("octet-stream") &&
    !contentType.includes("mp4")
  ) {
    return new Response("upstream is not media", { status: 502 });
  }

  const headers = new Headers();
  headers.set("Content-Type", contentType || "video/mp4");
  const length = res.headers.get("content-length");
  if (length) headers.set("Content-Length", length);
  const contentRange = res.headers.get("content-range");
  if (contentRange) headers.set("Content-Range", contentRange);
  const acceptRanges = res.headers.get("accept-ranges");
  if (acceptRanges) headers.set("Accept-Ranges", acceptRanges);
  headers.set("Access-Control-Allow-Origin", "*");
  // Signed URLs are unique per parse; never cache a proxied stream.
  headers.set("Cache-Control", "no-store");

  return new Response(res.body, { status: res.status, headers });
}

export function onRequest(): Response {
  return new Response("Method Not Allowed", { status: 405 });
}
