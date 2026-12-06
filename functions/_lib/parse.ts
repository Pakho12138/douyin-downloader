// Douyin parse pipeline, ported faithfully from the Muse Space version
// (server/src/actions.ts). Differences vs the Space version:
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
//   _lib/sign.ts): the relay trusts our signature instead of a host
//   allowlist, so a parser URL on ANY CDN host works.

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
  const cleaned = matches.map((m) => m.replace(/[)）\].,，。]+$/, ""));
  const douyin = cleaned.find(
    (m) =>
      m.includes("douyin.com") ||
      m.includes("iesdouyin.com") ||
      m.includes("amemv.com"),
  );
  return douyin ?? cleaned[0] ?? null;
}

export function isDouyinUrl(url: string): boolean {
  return (
    url.includes("douyin.com") ||
    url.includes("iesdouyin.com") ||
    url.includes("amemv.com")
  );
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

interface BugpkData {
  type?: string;
  title?: string;
  desc?: string;
  author?: { name?: string; avatar?: string };
  cover?: string;
  url?: string | null;
  quality?: string;
  duration?: number | null;
  size?: number;
  size_label?: string;
  images?: string[];
  live_photo?: { image?: string; video?: string }[];
  music?: { url?: string };
  extra?: {
    aweme_id?: string;
    statistics?: {
      digg_count?: number;
      comment_count?: number;
      collect_count?: number;
      share_count?: number;
    };
  };
}

async function parseViaBugpk(url: string): Promise<ParsedPost | null> {
  let res: Response;
  try {
    res = await fetch(
      `https://api.bugpk.com/api/douyin?url=${encodeURIComponent(url)}`,
      {
        headers: { "User-Agent": UA, Accept: "application/json" },
        // Short timeout: BugPk normally answers in ~2s; when it hangs,
        // fail fast so the fallback runs instead of making the user
        // stare at a spinner for the old 45s.
        signal: AbortSignal.timeout(20_000),
      },
    );
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const json = (await res.json().catch(() => null)) as {
    code?: number;
    data?: BugpkData | unknown[];
  } | null;
  if (!json || json.code !== 200 || !json.data || Array.isArray(json.data)) {
    return null;
  }
  const data = json.data;
  const awemeId = data.extra?.aweme_id;
  if (!awemeId) return null;

  const images = (data.images ?? []).filter(
    (u): u is string => typeof u === "string" && u.length > 0,
  );
  const clips: Clip[] = [];
  for (const [i, lp] of (data.live_photo ?? []).entries()) {
    if (!lp.video) continue;
    let imageIndex = lp.image
      ? images.findIndex((img) => urlPath(img) === urlPath(lp.image ?? ""))
      : -1;
    if (imageIndex < 0 && i < images.length) imageIndex = i;
    clips.push({ url: lp.video, imageIndex });
  }

  const isVideo = typeof data.url === "string" && data.url.length > 0;
  if (!isVideo && images.length === 0) return null;

  const stats = data.extra?.statistics;
  return {
    awemeId,
    title: (data.title ?? data.desc ?? "").trim() || "（无标题）",
    authorName: data.author?.name?.trim() || "未知作者",
    authorAvatarUrl: data.author?.avatar ?? null,
    coverUrl: data.cover ?? null,
    kind: isVideo ? "video" : "images",
    videoUrl: isVideo ? (data.url as string) : null,
    watermarkUrl: null,
    musicUrl: data.music?.url ?? null,
    quality: data.quality ? data.quality : null,
    durationSec: data.duration != null ? Math.round(data.duration) : null,
    sizeBytes: data.size ? data.size : null,
    sizeStr: data.size_label ? data.size_label : null,
    width: null,
    height: null,
    likeCount: stats?.digg_count ?? null,
    commentCount: stats?.comment_count ?? null,
    collectCount: stats?.collect_count ?? null,
    shareCount: stats?.share_count ?? null,
    imageUrls: isVideo ? [] : images,
    clips: isVideo ? [] : clips,
    expectClips: data.type === "live" || clips.length > 0,
  };
}

/* ---------- Xingzhige parser (fallback: videos and static image posts) ---------- */

interface XzgItem {
  title?: string;
  cover?: string;
  muisic?: string;
  music?: string;
  url?: string;
  ury?: string;
  quality?: string;
  duration?: number;
  size?: number;
  size_str?: string;
  width?: number;
  height?: number;
  images?: string[];
}

interface XzgResponse {
  code?: number;
  msg?: string;
  data?: {
    jx?: { item_id?: string; type?: string };
    author?: { name?: string; avatar?: string };
    stat?: {
      like?: number;
      comment?: number;
      collect?: number;
      share?: number;
      aweme_id?: string;
    };
    item?: XzgItem;
  };
}

async function callParseApi(url: string): Promise<XzgResponse> {
  let res: Response;
  try {
    res = await fetch(
      `https://api.xingzhige.com/API/douyin/?url=${encodeURIComponent(url)}`,
      {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      },
    );
  } catch {
    throw new Error("解析服务暂时连不上，请稍后重试");
  }
  if (!res.ok) {
    throw new Error(`解析服务返回异常（HTTP ${res.status}），请稍后重试`);
  }
  const json = (await res.json().catch(() => null)) as XzgResponse | null;
  if (!json) throw new Error("解析服务返回了无法识别的内容，请稍后重试");
  return json;
}

async function parseViaXingzhige(url: string): Promise<ParsedPost> {
  const json = await callParseApi(url);
  if (json.code !== 0 || !json.data) {
    throw new Error(json.msg ? `解析失败：${json.msg}` : "解析失败，请换个链接重试");
  }
  const item = json.data.item;
  const awemeId = json.data.jx?.item_id ?? json.data.stat?.aweme_id ?? null;
  if (!item || !awemeId) {
    throw new Error("解析结果不完整，请稍后重试");
  }
  const images = (item.images ?? []).filter(
    (u): u is string => typeof u === "string" && u.length > 0,
  );
  const isVideo = typeof item.url === "string" && item.url.length > 0;
  if (!isVideo && images.length === 0) {
    throw new Error("没有拿到可下载的内容，作品可能已被删除或设为私密");
  }
  return {
    awemeId,
    title: (item.title ?? "").trim() || "（无标题）",
    authorName: json.data.author?.name?.trim() || "未知作者",
    authorAvatarUrl: json.data.author?.avatar ?? null,
    coverUrl: item.cover ?? null,
    kind: isVideo ? "video" : "images",
    videoUrl: isVideo ? (item.url as string) : null,
    watermarkUrl: item.ury ?? null,
    musicUrl: item.muisic ?? item.music ?? null,
    quality: item.quality ?? null,
    durationSec: item.duration != null ? Math.round(item.duration) : null,
    sizeBytes: item.size ?? null,
    sizeStr: item.size_str ?? null,
    width: item.width ?? null,
    height: item.height ?? null,
    likeCount: json.data.stat?.like ?? null,
    commentCount: json.data.stat?.comment ?? null,
    collectCount: json.data.stat?.collect ?? null,
    shareCount: json.data.stat?.share ?? null,
    imageUrls: isVideo ? [] : images,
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
  const canonical = u.match(/\/(video|note)\/(\d{10,})/);
  if (canonical) {
    return {
      id: canonical[2] as string,
      kind: canonical[1] === "note" ? "note" : "video",
    };
  }
  const share = u.match(/\/share\/(video|slides)\/(\d{10,})/);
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
 * Short links (v.douyin.com) are resolved by following their redirect
 * server-side: a live short link lands on an iesdouyin share URL that
 * carries the aweme id, while an expired one lands on the Douyin home
 * page and yields null. Parsers intermittently fail on one URL form
 * while succeeding on the other, so the canonical form is a genuinely
 * different second shot, not a repeat of the same request.
 */
async function resolveCanonicalUrl(url: string): Promise<string | null> {
  const direct = awemeRefFromUrl(url);
  if (direct) return `https://www.douyin.com/${direct.kind}/${direct.id}`;
  if (!url.includes("v.douyin.com")) return null;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
    });
    const finalUrl = res.url;
    try {
      await res.body?.cancel();
    } catch {
      // best effort: only the final URL was needed
    }
    const ref = awemeRefFromUrl(finalUrl);
    return ref ? `https://www.douyin.com/${ref.kind}/${ref.id}` : null;
  } catch {
    return null;
  }
}

async function doParsePost(url: string): Promise<ParsedPost> {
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
  let best: ParsedPost | null = null;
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

  let shortLinkDead = false;
  const canonical = await resolveCanonicalUrl(url);
  if (canonical && canonical !== url) {
    const fromCanonical = await tryBugpk(canonical);
    if (fromCanonical) return fromCanonical;
  } else if (!canonical && url.includes("v.douyin.com")) {
    // The short link resolved to nothing (expired links land on the
    // Douyin home page): remember this for the error message below.
    shortLinkDead = true;
  }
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

export async function parsePost(url: string): Promise<ParsedPost> {
  const cached = parseCache.get(url);
  if (cached && Date.now() - cached.at < PARSE_CACHE_MS) {
    return cached.post;
  }
  const inflight = inflightParses.get(url);
  if (inflight) return inflight;
  const promise = doParsePost(url)
    .then((post) => {
      parseCache.set(url, { post, at: Date.now() });
      return post;
    })
    .finally(() => {
      inflightParses.delete(url);
    });
  inflightParses.set(url, promise);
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
  if (!url) return null;
  return `/api/image?url=${encodeURIComponent(url)}`;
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
  const images = parsed.imageUrls.map((u) => proxyImageUrl(u) as string);
  const clips: ClipView[] = await Promise.all(
    parsed.clips.map(async (clip) => ({
      videoUrl: clip.url,
      posterUrl:
        (clip.imageIndex >= 0 ? images[clip.imageIndex] : undefined) ??
        coverUrl,
      proxyUrl: await signedVideoPath(signEnv, clip.url),
    })),
  );
  return {
    id: 0,
    awemeId: parsed.awemeId,
    sourceUrl,
    kind: parsed.kind,
    title: parsed.title,
    authorName: parsed.authorName,
    authorAvatarUrl: proxyImageUrl(parsed.authorAvatarUrl),
    coverUrl,
    videoUrl: parsed.videoUrl,
    watermarkUrl: parsed.watermarkUrl,
    musicUrl: parsed.musicUrl,
    videoProxyUrl: await signedVideoPath(signEnv, parsed.videoUrl),
    musicProxyUrl: await signedVideoPath(signEnv, parsed.musicUrl),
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
