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

import { UA } from "../_lib/parse";

interface PagesContext {
  request: Request;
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
];

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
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

  const upstreamHeaders: Record<string, string> = {
    "User-Agent": UA,
    Referer: "https://www.douyin.com/",
  };
  const range = context.request.headers.get("Range");
  if (range) upstreamHeaders["Range"] = range;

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
