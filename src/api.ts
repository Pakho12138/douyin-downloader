// Client-side API shim — same call signatures the Space version exposed
// (parseVideo / refreshMedia / listHistory / deleteRecord / clearHistory),
// but with NO server database:
//
// - parseVideo / refreshMedia POST to the Cloudflare Pages Function at
//   /api/parse, which runs the Douyin parse pipeline and returns a record.
// - History TEXT records live in this browser's localStorage only
//   (newest first, capped at 100, deduped by awemeId): source link,
//   title, author, stats and parse time. Post media is NOT stored:
//   every record is passed through stripMediaForStorage before it is
//   written, so no signed media URL (video / music / images / clips —
//   and not the cover / avatar URLs either) ever lands in localStorage.
//   Opening a history record re-parses from its source link for fresh
//   media (see App's openFromHistory). Records written by older
//   versions, which did persist the full record with its signed URLs,
//   are stripped the same way on load (one-time migration in
//   loadHistory).
// - The two small thumbnails per record — cover and author avatar —
//   ARE stored, as blobs in IndexedDB (see thumbs.ts): localStorage
//   could not hold 100 records of images. They are captured from the
//   full in-memory record BEFORE the storage copy is stripped. The UI
//   prefers the stored blob and falls back to a default placeholder
//   image when the blob is missing.
// History is per-browser / per-device and never leaves the device.

import {
  cacheRecordThumbs,
  clearThumbs,
  deleteThumbsForRecord,
  getThumb,
  pruneThumbs,
  thumbKey,
} from "./thumbs";

export interface ClipView {
  videoUrl: string;
  posterUrl: string | null;
  /** Pre-signed /api/video relay path from the server (see
   *  functions/_lib/sign.ts); null when signing is unavailable. */
  proxyUrl?: string | null;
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
  /** Pre-signed /api/video relay paths for videoUrl / musicUrl. */
  videoProxyUrl?: string | null;
  musicProxyUrl?: string | null;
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

/** Shape returned by POST /api/parse (id is a placeholder; see below). */
type ServerRecord = Omit<RecordView, "id"> & { id: number };

const HISTORY_KEY = "douyin-downloader:history:v1";
const NEXT_ID_KEY = "douyin-downloader:next-id:v1";
const HISTORY_CAP = 100;

/**
 * The storage shape of a record: text metadata only. All signed media
 * URLs are nulled out — video / watermark / music, the 图文 image list,
 * live-photo clips, and the cover / avatar URLs (the thumbnails
 * themselves live as blobs in IndexedDB, captured before stripping).
 * In-memory records returned to the UI are never stripped; this only
 * shapes what is written to / read back from localStorage.
 */
function stripMediaForStorage(record: RecordView): RecordView {
  return {
    ...record,
    authorAvatarUrl: null,
    coverUrl: null,
    videoUrl: null,
    watermarkUrl: null,
    musicUrl: null,
    // The signed relay paths embed the raw media URLs in their query
    // string — they are media URLs for storage purposes and must be
    // stripped exactly like the raw ones.
    videoProxyUrl: null,
    musicProxyUrl: null,
    images: [],
    clips: [],
  };
}

function hasMediaUrls(record: RecordView): boolean {
  return Boolean(
    record.videoUrl ||
      record.watermarkUrl ||
      record.musicUrl ||
      record.videoProxyUrl ||
      record.musicProxyUrl ||
      record.coverUrl ||
      record.authorAvatarUrl ||
      record.images?.length ||
      record.clips?.length,
  );
}

function loadHistory(): RecordView[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const records = (parsed as RecordView[]).filter(
      (r) => r && typeof r.id === "number" && typeof r.awemeId === "string",
    );
    // One-time migration: records persisted by older versions still
    // carry their full signed media URLs. Strip them on load and write
    // the cleaned history straight back so the stale signed URLs do
    // not linger in localStorage.
    if (records.some(hasMediaUrls)) {
      const stripped = records.map(stripMediaForStorage);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(stripped));
      } catch {
        // If the rewrite fails the in-memory copy is still stripped;
        // the next load retries the migration.
      }
      return stripped;
    }
    return records;
  } catch {
    return [];
  }
}

function saveHistory(records: RecordView[]): void {
  // Media URLs are stripped before anything is written (see
  // stripMediaForStorage) — callers pass full in-memory records.
  let kept = records.slice(0, HISTORY_CAP).map(stripMediaForStorage);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(kept));
  } catch {
    // Quota exceeded: drop the oldest half and retry once so the
    // newest parse still lands. (Stripped records are small; this is
    // a safety net, not the expected path.)
    kept = kept.slice(0, Math.floor(HISTORY_CAP / 2));
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(kept));
    } catch {
      // Storage full/blocked — the in-memory result still displays; the
      // record just won't persist across reloads.
    }
  }
  // Records that fell out of history lose their stored thumbnails too.
  void pruneThumbs(new Set(kept.map((r) => r.id)));
}

function nextLocalId(): number {
  let next = 1;
  try {
    next = Number(localStorage.getItem(NEXT_ID_KEY) ?? "1") || 1;
    localStorage.setItem(NEXT_ID_KEY, String(next + 1));
  } catch {
    next = Date.now();
  }
  return next;
}

async function postParse(text: string): Promise<ServerRecord> {
  let res: Response;
  try {
    res = await fetch("/api/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch {
    throw new Error("解析服务暂时连不上，请稍后重试");
  }
  const json = (await res.json().catch(() => null)) as {
    record?: ServerRecord;
    error?: string;
  } | null;
  if (!res.ok || !json?.record) {
    throw new Error(json?.error || "解析失败，请稍后重试");
  }
  return json.record;
}

function sanitizeFilename(title: string, awemeId: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
  return `${cleaned || `douyin-${awemeId}`}.mp4`;
}

/**
 * Merge protection carried over from the Space version: a re-parse that
 * comes back without live-photo clips must never erase clips an earlier
 * parse already captured for this post. Posters are only kept when the
 * image lineup is unchanged; otherwise they fall back to the new cover.
 *
 * Accepted trade-off (P0, 2026-12-06): `existing` is now loaded from
 * storage, where clips are stripped before persisting, so after a page
 * reload existing.clips is always empty and this protection only helps
 * within the session that produced the clips in memory. Keeping clips
 * in localStorage just for this merge was rejected — signed media URLs
 * do not belong in persistent storage.
 */
function preserveClips(
  fresh: ServerRecord,
  existing: RecordView,
): ClipView[] {
  if (fresh.clips.length > 0) return fresh.clips;
  if (existing.clips.length === 0) return fresh.clips;
  const sameImages = existing.images.length === fresh.images.length;
  return existing.clips.map((clip) => ({
    videoUrl: clip.videoUrl,
    proxyUrl: clip.proxyUrl ?? null,
    posterUrl: sameImages ? clip.posterUrl : fresh.coverUrl,
  }));
}

export const api = {
  async parseVideo(args: { text: string }): Promise<{ record: RecordView }> {
    const parsed = await postParse(args.text);
    const history = loadHistory();
    const existing = history.find((r) => r.awemeId === parsed.awemeId);
    const record: RecordView = {
      ...parsed,
      // Re-parsing a known post refreshes its row in place (same local
      // id), mirroring the Space version's dedupe-by-awemeId upsert.
      id: existing ? existing.id : nextLocalId(),
      clips:
        parsed.kind === "images" && existing
          ? preserveClips(parsed, existing)
          : parsed.clips,
      createdAt: new Date().toISOString(),
    };
    const rest = history.filter((r) => r.awemeId !== parsed.awemeId);
    // Store the small cover/avatar blobs in IndexedDB FIRST, from the
    // full record — saveHistory strips the cover/avatar URLs (along
    // with all other media URLs) from the copy it persists, and the
    // history row keeps its pictures via these blobs.
    await cacheRecordThumbs(record);
    saveHistory([record, ...rest]);
    return { record };
  },

  async refreshMedia(args: {
    id: number;
  }): Promise<{ record: RecordView; filename: string }> {
    const history = loadHistory();
    const existing = history.find((r) => r.id === args.id);
    if (!existing) throw new Error("这条记录不存在，可能已被删除");

    const parsed = await postParse(existing.sourceUrl);
    if (existing.kind === "video") {
      if (!parsed.videoUrl) {
        throw new Error("重新解析失败，视频可能已被删除或设为私密");
      }
    } else if (parsed.kind === "images" && parsed.images.length === 0) {
      throw new Error("重新获取图片失败，请稍后重试");
    }

    const record: RecordView = {
      ...parsed,
      id: existing.id,
      sourceUrl: existing.sourceUrl,
      clips:
        existing.kind === "images"
          ? preserveClips(parsed, existing)
          : parsed.clips,
      // A refresh keeps the record's original position/time in history,
      // like the Space version's in-place row update.
      createdAt: existing.createdAt,
    };
    // Same order as parseVideo: capture the thumbnail blobs from the
    // full record before the stripped copy is persisted.
    await cacheRecordThumbs(record);
    saveHistory(history.map((r) => (r.id === args.id ? record : r)));
    return {
      record,
      filename: sanitizeFilename(existing.title, existing.awemeId),
    };
  },

  async listHistory(args: {
    limit: number;
  }): Promise<{ records: RecordView[] }> {
    const records = [...loadHistory()].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    // Backfill (fire-and-forget): records saved before thumbnails were
    // stored — or whose thumbnail fetch failed at parse time — get one
    // more chance while their signed URLs may still be alive. Stored
    // records no longer carry cover/avatar URLs at all (stripped
    // before persisting), so for them there is nothing to backfill
    // from — and cacheRecordThumbs must NOT be called with a URL-less
    // record, as it would delete the stored blobs instead.
    void (async () => {
      for (const r of records) {
        if (!r.coverUrl && !r.authorAvatarUrl) continue;
        const [cover, avatar] = await Promise.all([
          getThumb(thumbKey("cover", r.id)),
          getThumb(thumbKey("avatar", r.id)),
        ]);
        if (!cover || !avatar) await cacheRecordThumbs(r);
      }
    })();
    return { records: records.slice(0, args.limit) };
  },

  async deleteRecord(args: { id: number }): Promise<{ ok: true }> {
    saveHistory(loadHistory().filter((r) => r.id !== args.id));
    await deleteThumbsForRecord(args.id);
    return { ok: true };
  },

  async clearHistory(_args: Record<string, never>): Promise<{ ok: true }> {
    saveHistory([]);
    await clearThumbs();
    return { ok: true };
  },
};
