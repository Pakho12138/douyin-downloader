// GET /api/video?url=<encoded video/music URL>
// Streams one media file from Douyin's CDN through this origin. The
// CDN sends no CORS headers and checks Referer, so the browser cannot
// reliably fetch it directly for preview/download.
//
// Trust and cost boundaries:
// - HTTPS only, known Douyin/ByteDance CDN suffixes only, including
//   every redirect hop. A valid signature proves provenance/expiry but
//   never bypasses the host check.
// - Per-IP D1 rate limit (media fails open to memory limiting if D1 is
//   unavailable).
// - Ranged requests are clamped to 8 MiB, including open-ended ranges.
// - Whole-file requests are capped at 512 MiB.
// - Actual forwarded bytes are counted while streaming; upstream
//   headers are not trusted. If upstream ignores Range and returns
//   200, the requested slice is produced by skipping/limiting bytes.

import { fetchMediaUrl, validateMediaUrl } from "../_lib/media-url";
import { UA } from "../_lib/parse";
import { checkRateLimit, rateLimitTextResponse } from "../_lib/ratelimit";
import { verifyVideoSignature, type SignEnv } from "../_lib/sign";

interface PagesContext {
  request: Request;
  env?: SignEnv;
}

const MAX_RANGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const RATE_LIMIT_PER_MINUTE = 120;

type ParsedRange =
  | { kind: "explicit"; start: number; end: number; header: string }
  | { kind: "suffix"; suffix: number; header: string };

function parseRange(header: string): ParsedRange | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (startRaw === "" && endRaw === "") return null;
  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const clamped = Math.min(suffix, MAX_RANGE_BYTES);
    return { kind: "suffix", suffix: clamped, header: `bytes=-${clamped}` };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  const requestedEnd = endRaw === "" ? start + MAX_RANGE_BYTES - 1 : Number(endRaw);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return null;
  const end = Math.min(requestedEnd, start + MAX_RANGE_BYTES - 1);
  return { kind: "explicit", start, end, header: `bytes=${start}-${end}` };
}

function parseContentRange(
  value: string | null,
): { start: number; end: number; total: number | null } | null {
  if (!value) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    (total !== null && (!Number.isSafeInteger(total) || total <= end))
  ) {
    return null;
  }
  return { start, end, total };
}

function declaredLength(res: Response): number | null {
  const raw = res.headers.get("content-length");
  if (!raw) return null;
  const length = Number(raw);
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

/**
 * Stream at most `limit` bytes after skipping `skip` bytes. Reaching
 * the limit cancels the upstream reader instead of draining it.
 */
function boundedStream(
  body: ReadableStream<Uint8Array>,
  skip: number,
  limit: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let remainingSkip = skip;
  let remaining = limit;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (remaining > 0) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          let chunk = value;
          if (remainingSkip > 0) {
            if (chunk.byteLength <= remainingSkip) {
              remainingSkip -= chunk.byteLength;
              continue;
            }
            chunk = chunk.subarray(remainingSkip);
            remainingSkip = 0;
          }
          if (chunk.byteLength > remaining) {
            chunk = chunk.subarray(0, remaining);
          }
          remaining -= chunk.byteLength;
          controller.enqueue(chunk);
          if (remaining === 0) {
            await reader.cancel().catch(() => undefined);
            controller.close();
          }
          return;
        }
        await reader.cancel().catch(() => undefined);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  });
}

async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const requestUrl = new URL(context.request.url);
  const target = validateMediaUrl(requestUrl.searchParams.get("url"), "video");
  if (!target) {
    return new Response("invalid or unallowed url", { status: 400 });
  }

  const limit = await checkRateLimit(
    context.env,
    "video",
    context.request,
    RATE_LIMIT_PER_MINUTE,
    { failureMode: "open" },
  );
  if (!limit.allowed) return rateLimitTextResponse(limit);

  const sig = requestUrl.searchParams.get("sig");
  const exp = requestUrl.searchParams.get("exp");
  if (sig || exp) {
    const ok = await verifyVideoSignature(context.env, target, exp, sig);
    if (!ok) {
      return new Response("invalid or expired signature", { status: 403 });
    }
  }

  const rangeHeader = context.request.headers.get("Range");
  const range = rangeHeader ? parseRange(rangeHeader) : null;
  if (rangeHeader && !range) {
    return new Response("invalid range", {
      status: 416,
      headers: { "Content-Range": "bytes */*" },
    });
  }

  const upstreamHeaders: Record<string, string> = {
    "User-Agent": UA,
    Referer: "https://www.douyin.com/",
  };
  if (range) upstreamHeaders.Range = range.header;

  let res: Response;
  try {
    // No fixed AbortSignal timeout: it would stay attached to the
    // streamed body and could cut a large download mid-stream.
    res = await fetchMediaUrl(target, "video", {
      headers: upstreamHeaders,
      maxRedirects: 5,
    });
  } catch {
    return new Response("upstream fetch failed", { status: 502 });
  }

  if (res.status !== 200 && res.status !== 206) {
    await cancelBody(res);
    return new Response(`upstream returned ${res.status}`, { status: 502 });
  }
  if (!res.body) {
    return new Response("empty upstream body", { status: 502 });
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (
    !contentType.startsWith("video/") &&
    !contentType.startsWith("audio/") &&
    !contentType.includes("octet-stream") &&
    !contentType.includes("mp4")
  ) {
    await cancelBody(res);
    return new Response("upstream is not media", { status: 502 });
  }

  const length = declaredLength(res);
  const headers = new Headers();
  headers.set("Content-Type", contentType || "video/mp4");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cache-Control", "no-store");

  // Whole-file download path.
  if (!range) {
    if (res.status === 206) {
      await cancelBody(res);
      return new Response("unexpected upstream range response", { status: 502 });
    }
    if (length !== null && length > MAX_VIDEO_BYTES) {
      await cancelBody(res);
      return new Response("视频文件超过 512MB，请使用复制直链下载", {
        status: 413,
      });
    }
    if (length !== null) headers.set("Content-Length", String(length));
    return new Response(boundedStream(res.body, 0, MAX_VIDEO_BYTES), {
      status: 200,
      headers,
    });
  }

  // Upstream honored the range. Still count actual bytes: a 206 label
  // does not prove the body obeys the requested span.
  if (res.status === 206) {
    const contentRange = parseContentRange(res.headers.get("content-range"));
    const rangeLength = contentRange
      ? contentRange.end - contentRange.start + 1
      : null;
    const budget = Math.min(
      MAX_RANGE_BYTES,
      rangeLength ?? MAX_RANGE_BYTES,
      length ?? MAX_RANGE_BYTES,
    );
    if (contentRange) {
      const end = Math.min(contentRange.end, contentRange.start + budget - 1);
      headers.set(
        "Content-Range",
        `bytes ${contentRange.start}-${end}/${contentRange.total ?? "*"}`,
      );
      headers.set("Content-Length", String(end - contentRange.start + 1));
    } else if (length !== null) {
      headers.set("Content-Length", String(Math.min(length, budget)));
    }
    return new Response(boundedStream(res.body, 0, budget), {
      status: 206,
      headers,
    });
  }

  // Upstream ignored Range and returned the whole representation.
  // Produce the requested slice ourselves, bounded to 8 MiB.
  let skip: number;
  let limitBytes: number;
  if (range.kind === "explicit") {
    skip = range.start;
    limitBytes = range.end - range.start + 1;
    if (length !== null && skip >= length) {
      await cancelBody(res);
      return new Response("range not satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${length}` },
      });
    }
    const available = length === null ? limitBytes : Math.min(limitBytes, length - skip);
    headers.set(
      "Content-Range",
      `bytes ${skip}-${skip + available - 1}/${length ?? "*"}`,
    );
    if (length !== null) headers.set("Content-Length", String(available));
    limitBytes = available;
  } else {
    if (length === null) {
      await cancelBody(res);
      return new Response("upstream range unsupported", { status: 502 });
    }
    limitBytes = Math.min(range.suffix, length);
    skip = length - limitBytes;
    headers.set(
      "Content-Range",
      `bytes ${skip}-${length - 1}/${length}`,
    );
    headers.set("Content-Length", String(limitBytes));
  }

  return new Response(boundedStream(res.body, skip, limitBytes), {
    status: 206,
    headers,
  });
}

export function onRequest(): Response {
  return new Response("Method Not Allowed", { status: 405 });
}
