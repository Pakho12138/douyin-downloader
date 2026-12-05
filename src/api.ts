// Client-side API shim — same call signatures the Space version exposed
// (parseVideo / refreshMedia / listHistory / deleteRecord / clearHistory),
// but with NO server database:
//
// - parseVideo / refreshMedia POST to the Cloudflare Pages Function at
//   /api/parse, which runs the Douyin parse pipeline and returns a record.
// - History TEXT records live in this browser's localStorage only
//   (newest first, capped at 100, deduped by awemeId): source link,
//   title, author, stats and parse time. Post media (images / clips /
//   videos) is NOT stored — opening a record re-parses from its source
//   link for fresh media.
// - The two small thumbnails per record — cover and author avatar —
//   ARE stored, as blobs in IndexedDB (see thumbs.ts): localStorage
//   could not hold 100 records of images. The UI prefers the stored
//   blob and falls back to a default placeholder image when the blob
//   is missing or the live URL has expired.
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

function loadHistory(): RecordView[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as RecordView[]).filter(
      (r) => r && typeof r.id === "number" && typeof r.awemeId === "string",
    );
  } catch {
    return [];
  }
}

function saveHistory(records: RecordView[]): void {
  let kept = records.slice(0, HISTORY_CAP);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(kept));
  } catch {
    // Quota exceeded (many image-post records carry long signed URLs):
    // drop the oldest half and retry once so the newest parse still lands.
    kept = records.slice(0, Math.floor(HISTORY_CAP / 2));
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
    saveHistory([record, ...rest]);
    // Store the small cover/avatar blobs in IndexedDB so the history
    // row keeps its pictures after the signed URLs expire.
    await cacheRecordThumbs(record);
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
    saveHistory(history.map((r) => (r.id === args.id ? record : r)));
    await cacheRecordThumbs(record);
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
    // more chance while their signed URLs may still be alive.
    void (async () => {
      for (const r of records) {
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
