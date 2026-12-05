// GET /api/image?url=<encoded image URL>
// Proxies one image from Douyin's CDN:
// - douyinpic sends no CORS headers, so the browser cannot fetch these
//   images itself (needed for 显示 + 保存到本地);
// - JPEGs are passed through stripJpegIccProfile: 图文 screenshots keep
//   an Apple Display P3 ICC segment that some phone webviews refuse to
//   render (blank pages), and dropping it leaves the pixels untouched.
// Only Douyin-related CDN hosts are allowed — this is not an open proxy.

import { stripJpegIccProfile, UA } from "../_lib/parse";

interface PagesContext {
  request: Request;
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

  const raw = new Uint8Array(await res.arrayBuffer());
  if (raw.byteLength === 0) {
    return new Response("empty image", { status: 502 });
  }
  const bytes =
    contentType.includes("jpeg") || contentType.includes("jpg")
      ? stripJpegIccProfile(raw)
      : raw;

  return new Response(bytes, {
    headers: {
      "Content-Type": contentType,
      // Signed URLs are unique per parse; a short cache is enough and
      // keeps repeat views of a history record from re-hitting the CDN.
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export function onRequest(): Response {
  return new Response("Method Not Allowed", { status: 405 });
}
