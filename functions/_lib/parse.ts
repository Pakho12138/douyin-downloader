// Douyin parse pipeline, ported faithfully from the Muse Space version
// (server/src/actions.ts), with a self-hosted primary channel added
// 2026-12-31 (parseViaDetailApi: Douyin's own no-login detail API) after
// both third-party parsers died at once; BugPk / Xingzhige remain as
// fallbacks. Differences vs the Space version:
// - No database / blob storage: the result is returned to the client,
//   which keeps history in localStorage.
// - Cover / avatar / post images are NOT copied anywhere; their URLs are
//   rewritten to the /api/image proxy (Douyin's image CDN sends no CORS
//   headers and its JPEGs can carry ICC profiles some phone webviews
//   refuse to render — the proxy fixes both). Video / clip URLs stay
//   direct in the record (so 「复制直链」 hands out the real CDN link),
//   but the client plays and downloads them through the /api/video
//   relay: douyinvod sends no CORS headers either, so a direct browser
//   fetch rejects — an earlier version assumed CORS * and every video
//   download failed with a misleading "link expired" message.
// - Every video/music/clip URL additionally carries a pre-signed
//   relay path (videoProxyUrl / musicProxyUrl / clip.proxyUrl, see
//   _lib/sign.ts). Upstream URLs are validated against known
//   Douyin/ByteDance CDN suffixes before they are returned or signed;
//   the relay repeats that host check even for signed requests.

import {
  fetchWithValidatedRedirects,
  isDouyinPageUrl,
  isDouyinShortLink,
  validateDouyinPageUrl,
  validateMediaUrl,
} from "./media-url";
import { signedVideoPath, type SignEnv } from "./sign";

export const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";

export interface ClipView {
  videoUrl: string;
  posterUrl: string | null;
  /** Pre-signed /api/video relay path for this clip (see
   *  _lib/sign.ts); null when signing is unavailable, in which case
   *  the client builds an unsigned relay path as before. */
  proxyUrl: string | null;
}

export interface RecordView {
  id: number;
  awemeId: string;
  sourceUrl: string;
  kind: "video" | "images";
  title: string;
  authorName: string;
  authorAvatarUrl: string | null;
  coverUrl: string | null;
  videoUrl: string | null;
  watermarkUrl: string | null;
  musicUrl: string | null;
  /** Pre-signed /api/video relay paths for videoUrl / musicUrl (see
   *  _lib/sign.ts); null when signing is unavailable. */
  videoProxyUrl: string | null;
  musicProxyUrl: string | null;
  quality: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  sizeStr: string | null;
  width: number | null;
  height: number | null;
  likeCount: number | null;
  commentCount: number | null;
  collectCount: number | null;
  shareCount: number | null;
  images: string[];
  clips: ClipView[];
  createdAt: string;
}

type Clip = { url: string; imageIndex: number };

export function extractDouyinUrl(text: string): string | null {
  const matches = text.match(/https?:\/\/[^\s"'<>，。、；！？）】」]+/g);
  if (!matches || matches.length === 0) return null;
  for (const match of matches) {
    const cleaned = match.replace(/[)）\].,，。]+$/, "");
    const validated = validateDouyinPageUrl(cleaned);
    if (validated) return validated;
  }
  return null;
}

export function isDouyinUrl(url: string): boolean {
  return isDouyinPageUrl(url);
}

/* ---------- untrusted upstream payload helpers ---------- */

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function optionalString(value: unknown, maxLength = 4096): string | null {
  return typeof value === "string" && value.length <= maxLength ? value : null;
}

function requiredId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return typeof value === "string" && /^\d{5,30}$/.test(value) ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function optionalRoundedNumber(value: unknown): number | null {
  const number = optionalNumber(value);
  return number === null ? null : Math.round(number);
}

function validatedImageUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const urls: string[] = [];
  for (const item of value.slice(0, 100)) {
    const url = validateMediaUrl(item, "image");
    if (url) urls.push(url);
  }
  return urls;
}

const MAX_UPSTREAM_JSON_BYTES = 2 * 1024 * 1024;

async function readJsonCapped(
  res: Response,
  maxBytes = MAX_UPSTREAM_JSON_BYTES,
): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

async function fetchParserJson(
  url: string,
  allowedHost: string,
  timeoutMs: number,
  options: { userAgent?: string; maxBytes?: number } = {},
): Promise<unknown> {
  const res = await fetchWithValidatedRedirects(
    url,
    (candidate) => {
      try {
        const parsed = new URL(candidate);
        return parsed.protocol === "https:" &&
          parsed.hostname.toLowerCase() === allowedHost &&
          !parsed.username &&
          !parsed.password &&
          (!parsed.port || parsed.port === "443")
          ? parsed.toString()
          : null;
      } catch {
        return null;
      }
    },
    {
      headers: {
        "User-Agent": options.userAgent ?? UA,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
      maxRedirects: 3,
    },
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`upstream http ${res.status}`);
  }
  return readJsonCapped(res, options.maxBytes);
}

/* ---------- unified parse result ---------- */

interface ParsedPost {
  awemeId: string;
  title: string;
  authorName: string;
  authorAvatarUrl: string | null;
  coverUrl: string | null;
  kind: "video" | "images";
  videoUrl: string | null;
  watermarkUrl: string | null;
  musicUrl: string | null;
  quality: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  sizeStr: string | null;
  width: number | null;
  height: number | null;
  likeCount: number | null;
  commentCount: number | null;
  collectCount: number | null;
  shareCount: number | null;
  imageUrls: string[];
  clips: Clip[];
  /**
   * True when the upstream says this post carries live-photo clips
   * (BugPk type "live"). A live post that comes back with zero clips is
   * an incomplete parse, not a static post — the caller retries.
   */
  expectClips: boolean;
}

function urlPath(u: string): string {
  try {
    return new URL(u).pathname;
  } catch {
    return u;
  }
}

/* ---------- BugPk parser (primary: handles video, image posts and
   live-photo posts whose images each carry a video clip) ---------- */

async function parseViaBugpk(url: string): Promise<ParsedPost | null> {
  let json: unknown;
  try {
    // Short timeout: BugPk normally answers in ~2s; when it hangs,
    // fail fast so the fallback runs instead of making the user
    // stare at a spinner for the old 45s.
    json = await fetchParserJson(
      `https://api.bugpk.com/api/douyin?url=${encodeURIComponent(url)}`,
      "api.bugpk.com",
      20_000,
    );
  } catch {
    return null;
  }
  const root = asRecord(json);
  const data = asRecord(root?.data);
  if (!root || root.code !== 200 || !data) return null;

  const extra = asRecord(data.extra);
  const awemeId = requiredId(extra?.aweme_id);
  if (!awemeId) return null;

  const images = validatedImageUrls(data.images);
  const clips: Clip[] = [];
  const livePhotos = Array.isArray(data.live_photo)
    ? data.live_photo.slice(0, 100)
    : [];
  for (const [i, rawClip] of livePhotos.entries()) {
    const lp = asRecord(rawClip);
    const clipUrl = validateMediaUrl(lp?.video, "video");
    if (!clipUrl) continue;
    const posterUrl = validateMediaUrl(lp?.image, "image");
    let imageIndex = posterUrl
      ? images.findIndex((img) => urlPath(img) === urlPath(posterUrl))
      : -1;
    if (imageIndex < 0 && i < images.length) imageIndex = i;
    clips.push({ url: clipUrl, imageIndex });
  }

  const rawVideoUrl = optionalString(data.url);
  const videoUrl = validateMediaUrl(rawVideoUrl, "video");
  // A present-but-untrusted main URL is an upstream integrity failure,
  // not a static post. Reject the whole result so the fallback can run.
  if (rawVideoUrl && !videoUrl) return null;
  const isVideo = videoUrl !== null;
  if (!isVideo && images.length === 0) return null;

  const author = asRecord(data.author);
  const music = asRecord(data.music);
  const stats = asRecord(extra?.statistics);
  const title = optionalString(data.title, 2000) ?? optionalString(data.desc, 2000);
  return {
    awemeId,
    title: title?.trim() || "（无标题）",
    authorName: optionalString(author?.name, 500)?.trim() || "未知作者",
    authorAvatarUrl: validateMediaUrl(author?.avatar, "image"),
    coverUrl: validateMediaUrl(data.cover, "image"),
    kind: isVideo ? "video" : "images",
    videoUrl,
    watermarkUrl: null,
    musicUrl: validateMediaUrl(music?.url, "video"),
    quality: optionalString(data.quality, 200),
    durationSec: optionalRoundedNumber(data.duration),
    sizeBytes: optionalRoundedNumber(data.size),
    sizeStr: optionalString(data.size_label, 200),
    width: null,
    height: null,
    likeCount: optionalRoundedNumber(stats?.digg_count),
    commentCount: optionalRoundedNumber(stats?.comment_count),
    collectCount: optionalRoundedNumber(stats?.collect_count),
    shareCount: optionalRoundedNumber(stats?.share_count),
    imageUrls: isVideo ? [] : images,
    clips: isVideo ? [] : clips,
    expectClips: data.type === "live" || clips.length > 0,
  };
}

/* ---------- Xingzhige parser (fallback: videos and static image posts) ---------- */

async function parseViaXingzhige(url: string): Promise<ParsedPost> {
  let json: unknown;
  try {
    json = await fetchParserJson(
      `https://api.xingzhige.com/API/douyin/?url=${encodeURIComponent(url)}`,
      "api.xingzhige.com",
      30_000,
    );
  } catch {
    throw new Error("解析服务暂时连不上，请稍后重试");
  }
  const root = asRecord(json);
  const data = asRecord(root?.data);
  if (!root || root.code !== 0 || !data) {
    // Never surface the upstream's raw msg: it describes that
    // service's own state and may contain arbitrary text.
    throw new Error("解析失败，请换个链接重试");
  }
  const item = asRecord(data.item);
  const jx = asRecord(data.jx);
  const stat = asRecord(data.stat);
  const awemeId = requiredId(jx?.item_id) ?? requiredId(stat?.aweme_id);
  if (!item || !awemeId) {
    throw new Error("解析结果不完整，请稍后重试");
  }
  const images = validatedImageUrls(item.images);
  const rawVideoUrl = optionalString(item.url);
  const videoUrl = validateMediaUrl(rawVideoUrl, "video");
  if (rawVideoUrl && !videoUrl) {
    throw new Error("解析结果不完整，请稍后重试");
  }
  const isVideo = videoUrl !== null;
  if (!isVideo && images.length === 0) {
    throw new Error("没有拿到可下载的内容，作品可能已被删除或设为私密");
  }
  const author = asRecord(data.author);
  return {
    awemeId,
    title: optionalString(item.title, 2000)?.trim() || "（无标题）",
    authorName: optionalString(author?.name, 500)?.trim() || "未知作者",
    authorAvatarUrl: validateMediaUrl(author?.avatar, "image"),
    coverUrl: validateMediaUrl(item.cover, "image"),
    kind: isVideo ? "video" : "images",
    videoUrl,
    watermarkUrl: validateMediaUrl(item.ury, "video"),
    musicUrl: validateMediaUrl(item.muisic ?? item.music, "video"),
    quality: optionalString(item.quality, 200),
    durationSec: optionalRoundedNumber(item.duration),
    sizeBytes: optionalRoundedNumber(item.size),
    sizeStr: optionalString(item.size_str, 200),
    width: optionalRoundedNumber(item.width),
    height: optionalRoundedNumber(item.height),
    likeCount: optionalRoundedNumber(stat?.like),
    commentCount: optionalRoundedNumber(stat?.comment),
    collectCount: optionalRoundedNumber(stat?.collect),
    shareCount: optionalRoundedNumber(stat?.share),
    imageUrls: isVideo ? [] : images,
    clips: [],
    expectClips: false,
  };
}

/* ---------- Self-hosted parser (primary: Douyin's own no-login detail
   API, so parsing no longer depends on a third-party parse service
   staying up — BugPk and Xingzhige both died on 2026-12-31 while this
   endpoint kept answering. Method reference: jiuhunwl/short_videos
   Cloudflare Workers edition (non-commercial licence; this is an
   independent implementation for personal use). Video, image and
   live-photo posts all come from the same detail payload. ---------- */

const DETAIL_UA =
  "Mozilla/5.0 (Linux; Android 13; 2210132C Build/TKQ1.220829.002) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36";

function firstUrlOf(value: unknown): string | null {
  const record = asRecord(value);
  for (const key of ["url_list", "urlList"]) {
    const list = record?.[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string" && item) return item;
      }
    }
  }
  return null;
}

function urlCandidatesOf(value: unknown): string[] {
  const record = asRecord(value);
  const out: string[] = [];
  for (const key of ["url_list", "urlList"]) {
    const list = record?.[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string" && item) out.push(item);
      }
    }
  }
  return out;
}

/**
 * Picks a playable CDN URL from a play_addr candidate list: the v3-web
 * line first, then v26-web rewritten onto the v26-luna host (the raw
 * v26-web host refuses relay fetches), then whatever came first. Every
 * candidate still has to pass the media host allowlist, and the
 * watermarked playwm path is rewritten to the clean play path.
 */
function pickPlayUrl(candidates: string[]): string | null {
  let v26: string | null = null;
  let first: string | null = null;
  for (const raw of candidates) {
    const cleaned = raw.replace(/playwm/g, "play");
    const validated = validateMediaUrl(cleaned, "video");
    if (!validated) continue;
    if (!first) first = validated;
    if (validated.includes("v3-web")) return validated;
    if (!v26 && validated.includes("v26-web")) {
      v26 = validateMediaUrl(
        validated.replace(/\/\/([^/]+)/, "//v26-luna.douyinvod.com"),
        "video",
      );
    }
  }
  return v26 ?? first;
}

function vidOf(videoInfo: JsonRecord | null): string | null {
  const playAddr = asRecord(videoInfo?.play_addr);
  const uri = optionalString(playAddr?.uri, 128) ?? optionalString(videoInfo?.uri, 128);
  return uri && /^[A-Za-z0-9_-]{5,128}$/.test(uri) ? uri : null;
}

/**
 * Resolves a vid to the original-quality CDN URL: the play endpoint
 * 302-redirects to it. Every hop must stay on the media allowlist.
 * Returns null when resolution fails — the caller keeps the bit_rate
 * URL it already has.
 */
async function resolveOriginalUrl(vid: string | null): Promise<string | null> {
  if (!vid) return null;
  let current =
    `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(vid)}&ratio=default&line=0`;
  try {
    for (let hop = 0; hop < 3; hop++) {
      const res = await fetch(current, {
        headers: { "User-Agent": DETAIL_UA },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 300 || res.status >= 400) return null;
      const location = res.headers.get("location");
      if (!location) return null;
      const next = validateMediaUrl(
        new URL(location, current).toString().replace(/playwm/g, "play"),
        "video",
      );
      if (!next) return null;
      current = next;
      if (!current.includes("aweme.snssdk.com")) return current;
    }
    return null;
  } catch {
    return null;
  }
}

async function requestAwemeDetail(
  awemeId: string,
  aid: string,
): Promise<JsonRecord | null> {
  let json: unknown;
  try {
    const params = new URLSearchParams({
      aweme_id: awemeId,
      aid,
      device_platform: "web",
      version_code: "190500",
      version_name: "19.5.0",
    });
    json = await fetchParserJson(
      `https://api.amemv.com/aweme/v1/aweme/detail/?${params.toString()}`,
      "api.amemv.com",
      12_000,
      { userAgent: DETAIL_UA, maxBytes: 4 * 1024 * 1024 },
    );
  } catch {
    return null;
  }
  const root = asRecord(json);
  if (!root || root.status_code !== 0) return null;
  const detail = asRecord(root.aweme_detail);
  if (!detail || String(detail.aweme_id ?? "") !== awemeId) return null;
  return detail;
}

function detailImages(detail: JsonRecord): JsonRecord[] {
  for (const key of ["images", "image_list"]) {
    const list = detail[key];
    if (Array.isArray(list) && list.length > 0) {
      return list
        .slice(0, 100)
        .map((item) => asRecord(item))
        .filter((item): item is JsonRecord => item !== null);
    }
  }
  return [];
}

async function parseViaDetailApi(awemeId: string): Promise<ParsedPost | null> {
  if (!/^[1-9]\d{15,19}$/.test(awemeId)) return null;
  // Videos prefer the 精选 aid (it carries play_count); image and
  // live-photo posts need aid 6383 for their image/clip payload.
  let detail = await requestAwemeDetail(awemeId, "392139");
  const primaryHasImages = detail !== null && detailImages(detail).length > 0;
  const primaryVideo = asRecord(detail?.video);
  const primaryHasVideo =
    primaryVideo !== null &&
    (asRecord(primaryVideo.play_addr) !== null ||
      (Array.isArray(primaryVideo.bit_rate) && primaryVideo.bit_rate.length > 0));
  if (!detail || primaryHasImages || !primaryHasVideo) {
    const fallback = await requestAwemeDetail(awemeId, "6383");
    if (fallback) detail = fallback;
  }
  if (!detail) return null;

  const author = asRecord(detail.author);
  const music = asRecord(detail.music);
  const stats = asRecord(detail.statistics);
  const video = asRecord(detail.video);
  const rawDuration = optionalNumber(video?.duration);
  const base = {
    awemeId,
    title:
      optionalString(detail.desc, 2000)?.trim() ||
      optionalString(detail.item_title, 2000)?.trim() ||
      "（无标题）",
    authorName: optionalString(author?.nickname, 500)?.trim() || "未知作者",
    authorAvatarUrl: validateMediaUrl(
      firstUrlOf(author?.avatar_thumb) ?? firstUrlOf(author?.avatar_medium),
      "image",
    ),
    coverUrl: validateMediaUrl(
      firstUrlOf(video?.origin_cover) ??
        firstUrlOf(video?.cover) ??
        firstUrlOf(detail.cover),
      "image",
    ),
    watermarkUrl: null,
    musicUrl: validateMediaUrl(firstUrlOf(music?.play_url), "video"),
    durationSec:
      rawDuration === null
        ? null
        : Math.round(rawDuration >= 1000 ? rawDuration / 1000 : rawDuration),
    likeCount: optionalRoundedNumber(stats?.digg_count),
    commentCount: optionalRoundedNumber(stats?.comment_count),
    collectCount: optionalRoundedNumber(stats?.collect_count),
    shareCount: optionalRoundedNumber(stats?.share_count),
  };

  const images = detailImages(detail);
  if (images.length > 0) {
    const imageUrls: string[] = [];
    const clipJobs: { imageIndex: number; fallbackUrl: string; vid: string | null }[] = [];
    let expectClips = false;
    for (const img of images) {
      const imgUrl = validateMediaUrl(firstUrlOf(img), "image");
      if (!imgUrl) continue;
      const imageIndex = imageUrls.length;
      imageUrls.push(imgUrl);
      const clipVideo = asRecord(img.video);
      if (clipVideo && (asRecord(clipVideo.play_addr) || vidOf(clipVideo))) {
        expectClips = true;
        const fallbackUrl = pickPlayUrl(
          urlCandidatesOf(asRecord(clipVideo.play_addr)),
        );
        if (fallbackUrl) {
          clipJobs.push({ imageIndex, fallbackUrl, vid: vidOf(clipVideo) });
        }
      }
    }
    if (imageUrls.length === 0) return null;
    // Original-quality clip URLs, bounded concurrency like the
    // reference implementation; failures keep the play_addr URL.
    const clips: Clip[] = [];
    for (let i = 0; i < clipJobs.length; i += 8) {
      const batch = clipJobs.slice(i, i + 8);
      const resolved = await Promise.all(
        batch.map((job) => resolveOriginalUrl(job.vid)),
      );
      batch.forEach((job, j) => {
        clips.push({
          url: resolved[j] ?? job.fallbackUrl,
          imageIndex: job.imageIndex,
        });
      });
    }
    return {
      ...base,
      coverUrl: base.coverUrl ?? imageUrls[0] ?? null,
      kind: "images",
      videoUrl: null,
      quality: null,
      sizeBytes: null,
      sizeStr: null,
      width: null,
      height: null,
      imageUrls,
      clips,
      expectClips,
    };
  }

  if (!video) return null;
  const bitRates = (Array.isArray(video.bit_rate) ? video.bit_rate : [])
    .map((item) => asRecord(item))
    .filter((item): item is JsonRecord => item !== null)
    .sort(
      (a, b) =>
        (optionalNumber(b.bit_rate) ?? 0) - (optionalNumber(a.bit_rate) ?? 0),
    );
  let videoUrl: string | null = null;
  let quality: string | null = null;
  let sizeBytes: number | null = null;
  let width: number | null = optionalRoundedNumber(video.width);
  let height: number | null = optionalRoundedNumber(video.height);
  for (const rate of bitRates) {
    const picked = pickPlayUrl(urlCandidatesOf(asRecord(rate.play_addr)));
    if (!picked) continue;
    videoUrl = picked;
    quality = optionalString(rate.gear_name, 200);
    sizeBytes =
      optionalRoundedNumber(rate.data_size) ??
      optionalRoundedNumber(asRecord(rate.play_addr)?.data_size);
    width = optionalRoundedNumber(rate.width) ?? width;
    height = optionalRoundedNumber(rate.height) ?? height;
    break;
  }
  if (!videoUrl) {
    videoUrl = pickPlayUrl(urlCandidatesOf(asRecord(video.play_addr)));
    sizeBytes = optionalRoundedNumber(asRecord(video.play_addr)?.data_size);
  }
  const original = await resolveOriginalUrl(vidOf(video));
  if (original) {
    videoUrl = original;
    quality = "original";
    // The original file is not the bit_rate file; its size is unknown
    // until the relay streams it, so do not report the smaller size.
    sizeBytes = null;
  }
  if (!videoUrl) return null;
  return {
    ...base,
    kind: "video",
    videoUrl,
    quality: quality ?? optionalString(video.ratio, 200),
    sizeBytes,
    sizeStr: null,
    width,
    height,
    imageUrls: [],
    clips: [],
    expectClips: false,
  };
}

/**
 * A parse result counts as complete when it is a plain video, a static
 * image post, or a live-photo post whose clips actually came back. A
 * "live" post with zero clips means BugPk answered half-way (it does
 * this intermittently) — accepting it would silently drop the videos,
 * which is exactly the "只剩图片和标题" failure.
 */
function isCompleteParse(post: ParsedPost): boolean {
  return post.kind === "video" || !post.expectClips || post.clips.length > 0;
}

/**
 * Extracts the aweme id + post kind from a Douyin URL in any of the
 * shapes Douyin produces: canonical /video/<id> or /note/<id>, and the
 * iesdouyin share form /share/video/<id> or /share/slides/<id>.
 */
function awemeRefFromUrl(
  u: string,
): { id: string; kind: "video" | "note" } | null {
  const validated = validateDouyinPageUrl(u);
  if (!validated) return null;
  const pathname = new URL(validated).pathname;
  const canonical = pathname.match(/^\/(video|note)\/(\d{10,})(?:\/|$)/);
  if (canonical) {
    return {
      id: canonical[2] as string,
      kind: canonical[1] === "note" ? "note" : "video",
    };
  }
  const share = pathname.match(/^\/share\/(video|slides)\/(\d{10,})(?:\/|$)/);
  if (share) {
    return {
      id: share[2] as string,
      kind: share[1] === "slides" ? "note" : "video",
    };
  }
  return null;
}

/**
 * Builds the canonical www.douyin.com/video|note/<id> URL for a link.
 * Short links (exact host v.douyin.com) are resolved manually, hop by
 * hop, and every redirect target must remain on a Douyin page host.
 * A live short link lands on an iesdouyin share URL that carries the
 * aweme id, while an expired one lands on the Douyin home page and
 * yields null.
 */
async function resolveCanonicalUrl(url: string): Promise<string | null> {
  const direct = awemeRefFromUrl(url);
  if (direct) return `https://www.douyin.com/${direct.kind}/${direct.id}`;
  if (!isDouyinShortLink(url)) return null;

  let current = validateDouyinPageUrl(url);
  if (!current) return null;
  try {
    for (let hop = 0; hop <= 5; hop++) {
      const res = await fetch(current, {
        headers: { "User-Agent": UA },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 300 || res.status >= 400) {
        const ref = awemeRefFromUrl(current);
        return ref ? `https://www.douyin.com/${ref.kind}/${ref.id}` : null;
      }
      const location = res.headers.get("location");
      if (!location || hop === 5) return null;
      const next = validateDouyinPageUrl(new URL(location, current).toString());
      if (!next) return null;
      const ref = awemeRefFromUrl(next);
      if (ref) return `https://www.douyin.com/${ref.kind}/${ref.id}`;
      current = next;
    }
    return null;
  } catch {
    return null;
  }
}

async function doParsePost(url: string): Promise<ParsedPost> {
  // Self-hosted detail-API parse first: it needs only the aweme id, so
  // resolve the canonical URL up front (instant for canonical links,
  // one redirect hop for short links). A complete result returns
  // immediately and no third-party parser is touched at all; an
  // incomplete one (live post without clips) is kept as `best` while
  // the third-party chain below gets its chance to do better.
  const canonical = await resolveCanonicalUrl(url);
  const shortLinkDead = !canonical && isDouyinShortLink(url);
  let best: ParsedPost | null = null;
  const ref = canonical ? awemeRefFromUrl(canonical) : null;
  if (ref) {
    const self = await parseViaDetailApi(ref.id);
    if (self && isCompleteParse(self)) return self;
    if (self) best = self;
  }

  // Xingzhige starts immediately, in parallel: if BugPk hangs or fails,
  // the fallback's answer is already on its way instead of only starting
  // after a long timeout. (Xingzhige never returns live-photo clips, so
  // a complete BugPk result always wins over it.)
  const xzgPromise = parseViaXingzhige(url).then(
    (post) => ({ ok: true as const, post }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  // BugPk is the only source that returns live-photo clips, but it
  // flakes intermittently — a hard failure (HTTP 500 / timeout) used to
  // fall straight through to the fallback, and now that the fallback
  // itself is unreliable (it answers 源异常 even for healthy videos),
  // one BugPk hiccup failed the whole parse. So BugPk gets several
  // genuinely different shots: the pasted URL, one retry when a live
  // post comes back without clips, and finally the canonical
  // /video|note/<id> form of the same post.
  const tryBugpk = async (candidate: string): Promise<ParsedPost | null> => {
    let post = await parseViaBugpk(candidate);
    if (post && !isCompleteParse(post)) {
      // Live post but no clips: BugPk flaked — one immediate retry
      // usually returns the full payload (verified against the live API).
      const retry = await parseViaBugpk(candidate);
      if (
        retry &&
        (isCompleteParse(retry) || retry.imageUrls.length > post.imageUrls.length)
      ) {
        post = retry;
      }
    }
    if (post && (!best || post.imageUrls.length > best.imageUrls.length)) {
      best = post;
    }
    return post && isCompleteParse(post) ? post : null;
  };

  const fromOriginal = await tryBugpk(url);
  if (fromOriginal) return fromOriginal;

  if (canonical && canonical !== url) {
    const fromCanonical = await tryBugpk(canonical);
    if (fromCanonical) return fromCanonical;
  }
  // shortLinkDead (computed above): the short link resolved to nothing
  // — expired links land on the Douyin home page — which selects the
  // more specific error message below.
  if (best) return best;

  const xzg = await xzgPromise;
  if (xzg.ok) return xzg.post;
  if (canonical && canonical !== url) {
    // Last shot: the fallback on the canonical URL — its resolver takes
    // a different path than the one that just failed on the short link.
    try {
      return await parseViaXingzhige(canonical);
    } catch {
      // fall through to the unified error below
    }
  }
  // Never surface a single upstream's raw message here: when every
  // source has failed, the fallback's msg (资源id获取失败 / 源异常)
  // describes its own state, not the link's, and misleads the user.
  throw new Error(
    shortLinkDead
      ? "这个分享链接已失效或不完整，请回抖音重新复制一次链接再试"
      : "解析失败，请稍后重试；如果作品已被删除或设为私密，也会解析失败",
  );
}

/* Duplicate-parse合并 + short-lived result cache: pasting the same link
   twice (or the client retrying) must not re-hit the upstreams. Signed
   URLs stay valid far longer than the 2-minute cache window. (In the
   Pages runtime this cache is per-isolate / best-effort.) */
const inflightParses = new Map<string, Promise<ParsedPost>>();
const parseCache = new Map<string, { post: ParsedPost; at: number }>();
const PARSE_CACHE_MS = 120_000;
const PARSE_CACHE_MAX_ENTRIES = 200;

function parseCacheKey(url: string): string {
  const ref = awemeRefFromUrl(url);
  return ref ? `aweme:${ref.kind}:${ref.id}` : url;
}

function pruneParseCache(now = Date.now()): void {
  for (const [key, entry] of parseCache) {
    if (now - entry.at >= PARSE_CACHE_MS) parseCache.delete(key);
  }
  while (parseCache.size > PARSE_CACHE_MAX_ENTRIES) {
    const oldest = parseCache.keys().next().value as string | undefined;
    if (!oldest) break;
    parseCache.delete(oldest);
  }
}

export async function parsePost(url: string): Promise<ParsedPost> {
  const validatedUrl = validateDouyinPageUrl(url);
  if (!validatedUrl) throw new Error("这看起来不是抖音链接，请粘贴抖音分享链接");
  const key = parseCacheKey(validatedUrl);
  pruneParseCache();
  const cached = parseCache.get(key);
  if (cached) {
    // Refresh insertion order for the bounded cache.
    parseCache.delete(key);
    parseCache.set(key, cached);
    return cached.post;
  }
  const inflight = inflightParses.get(key);
  if (inflight) return inflight;
  const promise = doParsePost(validatedUrl)
    .then((post) => {
      // Incomplete live-photo results are useful as a last resort for
      // this request, but caching them would freeze the missing clips
      // for every repeat parse in the window.
      if (isCompleteParse(post)) {
        parseCache.set(key, { post, at: Date.now() });
        pruneParseCache();
      }
      return post;
    })
    .finally(() => {
      inflightParses.delete(key);
    });
  inflightParses.set(key, promise);
  return promise;
}

/**
 * Removes embedded ICC profile segments (APP2 "ICC_PROFILE") from JPEG
 * bytes. The stills of a live-photo post come through untouched, but the
 * static pages of a 图文 post are usually phone screenshots that Douyin's
 * CDN re-encodes to JPEG while keeping the phone's Apple Display P3 ICC
 * profile — and some phone webview decoders refuse to render those files
 * at all (the post's pages 2/4/6 show blank while 1/3/5 render). The ICC
 * block is metadata only; dropping it leaves the pixels untouched and the
 * file a plain sRGB JPEG every decoder accepts. Any structural surprise
 * returns the original bytes unchanged.
 */
export function stripJpegIccProfile(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }
  const chunks: Uint8Array[] = [bytes.subarray(0, 2)];
  let i = 2;
  let sawSos = false;
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return bytes;
    const marker = bytes[i + 1] as number;
    if (marker === 0xff) {
      // Fill byte before a marker; keep it and move one step.
      chunks.push(bytes.subarray(i, i + 1));
      i += 1;
      continue;
    }
    if (marker === 0xda) {
      // Start of scan: copy the rest verbatim.
      chunks.push(bytes.subarray(i));
      sawSos = true;
      i = bytes.length;
      break;
    }
    if (marker === 0xd9) {
      chunks.push(bytes.subarray(i, i + 2));
      i += 2;
      break;
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      chunks.push(bytes.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 3 >= bytes.length) return bytes;
    const segLen = ((bytes[i + 2] as number) << 8) | (bytes[i + 3] as number);
    if (segLen < 2 || i + 2 + segLen > bytes.length) return bytes;
    const isIcc =
      marker === 0xe2 &&
      segLen >= 13 &&
      bytes[i + 4] === 0x49 && // I
      bytes[i + 5] === 0x43 && // C
      bytes[i + 6] === 0x43 && // C
      bytes[i + 7] === 0x5f && // _
      bytes[i + 8] === 0x50 && // P
      bytes[i + 9] === 0x52 && // R
      bytes[i + 10] === 0x4f && // O
      bytes[i + 11] === 0x46 && // F
      bytes[i + 12] === 0x49 && // I
      bytes[i + 13] === 0x4c && // L
      bytes[i + 14] === 0x45; // E
    if (!isIcc) chunks.push(bytes.subarray(i, i + 2 + segLen));
    i += 2 + segLen;
  }
  if (!sawSos) return bytes;
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  if (total >= bytes.length) return bytes;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (out[0] !== 0xff || out[1] !== 0xd8) return bytes;
  return out;
}

export function sanitizeFilename(title: string, awemeId: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
  return `${cleaned || `douyin-${awemeId}`}.mp4`;
}

/* ---------- record view (image URLs rewritten to the proxy) ---------- */

function proxyImageUrl(url: string | null): string | null {
  const validated = validateMediaUrl(url, "image");
  return validated ? `/api/image?url=${encodeURIComponent(validated)}` : null;
}

/**
 * Builds the RecordView the client expects. `id` is 0 on purpose: the
 * client assigns its own local id when it saves the record into
 * localStorage history. A clip whose poster still is unknown keeps
 * imageIndex -1 semantics from the Space version: poster falls back to
 * the post's cover.
 */
export async function toRecordView(
  parsed: ParsedPost,
  sourceUrl: string,
  signEnv?: SignEnv,
): Promise<RecordView> {
  const coverUrl = proxyImageUrl(parsed.coverUrl);
  const images = parsed.imageUrls
    .map((u) => proxyImageUrl(u))
    .filter((u): u is string => u !== null);
  const validClips = parsed.clips
    .map((clip) => ({ ...clip, url: validateMediaUrl(clip.url, "video") }))
    .filter((clip): clip is Clip => clip.url !== null);
  const clips: ClipView[] = await Promise.all(
    validClips.map(async (clip) => ({
      videoUrl: clip.url,
      posterUrl:
        (clip.imageIndex >= 0 ? images[clip.imageIndex] : undefined) ??
        coverUrl,
      proxyUrl: await signedVideoPath(signEnv, clip.url),
    })),
  );
  const videoUrl = validateMediaUrl(parsed.videoUrl, "video");
  const musicUrl = validateMediaUrl(parsed.musicUrl, "video");
  return {
    id: 0,
    awemeId: parsed.awemeId,
    sourceUrl,
    kind: parsed.kind,
    title: parsed.title,
    authorName: parsed.authorName,
    authorAvatarUrl: proxyImageUrl(parsed.authorAvatarUrl),
    coverUrl,
    videoUrl,
    watermarkUrl: validateMediaUrl(parsed.watermarkUrl, "video"),
    musicUrl,
    videoProxyUrl: await signedVideoPath(signEnv, videoUrl),
    musicProxyUrl: await signedVideoPath(signEnv, musicUrl),
    quality: parsed.quality,
    durationSec: parsed.durationSec,
    sizeBytes: parsed.sizeBytes,
    sizeStr: parsed.sizeStr,
    width: parsed.width,
    height: parsed.height,
    likeCount: parsed.likeCount,
    commentCount: parsed.commentCount,
    collectCount: parsed.collectCount,
    shareCount: parsed.shareCount,
    images,
    clips,
    createdAt: new Date().toISOString(),
  };
}
