import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type RecordView } from "./api";
import { StoredThumb } from "./StoredThumb";

type ClipView = RecordView["clips"][number];

/* ---------- helpers ---------- */

function fmtCount(n: number | null): string {
  if (n == null) return "—";
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, "")}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(n);
}

function fmtDuration(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function triggerDownload(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function isTouchDevice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

/**
 * A file (or set of files) fetched into the page and staged on its
 * download button. Delivery is deliberately a SECOND tap on that same
 * button, for two reasons:
 * - A web page cannot write to the phone's photo library directly.
 *   The only route is the system share sheet (`navigator.share` with
 *   files → 「存储视频/存储图像」), and iOS only opens that sheet while
 *   a fresh user gesture is active — a long fetch always outlives the
 *   original tap's activation, so share-after-fetch silently fails.
 * - The single-tap alternative (blob + <a download>) hands the file
 *   to the browser's own download manager: it lands in Files, not the
 *   photo library, and Safari shows it downloading all over again.
 * So: first tap fetches the bytes once (progress on the button) and
 * the label switches to 「保存」; the second tap is a new
 * gesture, so the share call inside its handler goes through and the
 * user saves to the library from the system sheet. The bytes are
 * never transferred twice.
 */
type PreparedFile = { blob: Blob; filename: string };
type PreparedSave = {
  key: string;
  recordId: number;
  files: PreparedFile[];
  label: string;
};

/**
 * Same-origin relay for a CDN media URL (see functions/api/video.ts):
 * the douyinvod hosts send no CORS headers, so a direct browser fetch
 * for downloading rejects — the relay streams it through this origin
 * instead. Also used as the <video> preview source so playback gets a
 * proper Douyin Referer and Range support for seeking.
 */
function mediaProxy(url: string): string {
  return `/api/video?url=${encodeURIComponent(url)}`;
}

/**
 * Relay path for a media URL: prefer the pre-signed path the server
 * issued with the record (see functions/_lib/sign.ts — it works on
 * any CDN host, which the unsigned path's host allowlist does not);
 * fall back to building an unsigned relay path from the raw URL.
 */
function relaySrc(
  proxyUrl: string | null | undefined,
  rawUrl: string | null,
): string {
  return proxyUrl ?? (rawUrl ? mediaProxy(rawUrl) : "");
}

function baseName(title: string, awemeId: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
  return cleaned || `douyin-${awemeId}`;
}

/* ---------- download progress (shown on the download button itself) ---------- */

interface DlProgress {
  received: number;
  total: number | null;
  elapsedSec: number;
}

/** Real percentage of a download, or null while no total is known. */
function dlPercent(p: DlProgress | undefined): number | null {
  if (!p || p.total == null || p.total <= 0) return null;
  return Math.min(100, Math.round((p.received / p.total) * 100));
}

/**
 * Busy label for a download button — just the verb and the
 * percentage («下载中 45%»), aligned with the Space version's final
 * spec: the button stays uncrowded and no byte-size figures are
 * shown. Transfers are single streaming requests (speed first), so
 * the percentage jumps coarsely; every number shown is real. While
 * no total exists yet, the label falls back to 「下载中 · 5 秒」 —
 * elapsed seconds, so a slow start never looks frozen.
 */
function dlLabel(p: DlProgress | undefined, verb = "下载中"): string {
  if (!p) return `${verb}…`;
  const pct = dlPercent(p);
  if (pct != null) {
    return `${verb} ${pct}%`;
  }
  const elapsed = Math.max(0, Math.floor(p.elapsedSec));
  return elapsed > 0 ? `${verb} · ${elapsed} 秒` : `${verb}…`;
}

/**
 * Progress fill rendered INSIDE the download button itself (Space
 * version): a darker layer sweeping across the button at the real
 * byte percentage; until a percentage exists, a one-third-wide
 * indeterminate bar sweeps instead. The label sits above it.
 */
function ButtonProgressFill({ progress }: { progress: DlProgress | undefined }) {
  const percent = dlPercent(progress);
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      {percent == null ? (
        <span className="dl-indeterminate-bar block h-full w-1/3 bg-black/20" />
      ) : (
        <span
          className="block h-full bg-black/20 transition-[width] duration-200 ease-out"
          style={{ width: `${percent}%` }}
        />
      )}
    </span>
  );
}

function imageExt(contentType: string): string {
  if (contentType.includes("png")) return "png";
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("gif")) return "gif";
  return "jpg";
}

/** Music filenames take their extension from the fetched blob's
 *  content type — music URLs often carry no suffix at all; anything
 *  unrecognised (or a missing type) falls back to .mp3. */
function audioExt(contentType: string): string {
  if (contentType.includes("mp4") || contentType.includes("m4a") || contentType.includes("aac")) return "m4a";
  if (contentType.includes("ogg")) return "ogg";
  if (contentType.includes("wav")) return "wav";
  return "mp3";
}

/* ---------- icons ---------- */

function IconDownload({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" /><path d="m6.5 10.5 5.5 5.5 5.5-5.5" /><path d="M4 20h16" />
    </svg>
  );
}
function IconLink({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 14a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 10a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </svg>
  );
}
function IconTrash({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7h16" /><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
    </svg>
  );
}
function IconMusic({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
    </svg>
  );
}
function IconPaste({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    </svg>
  );
}
function IconHeart({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 21s-7.5-4.9-10-9.3C.4 8.6 2.3 5 5.7 5c2 0 3.4 1.1 4.3 2.4h4C15 6.1 16.4 5 18.4 5c3.4 0 5.3 3.6 3.6 6.7C19.5 16.1 12 21 12 21Z" transform="scale(0.92) translate(1 0)" />
    </svg>
  );
}
function IconComment({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-3-.4-4.2-1.1L3 20l1.1-5.3A8.5 8.5 0 1 1 21 11.5Z" />
    </svg>
  );
}
function IconStar({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="m12 2.5 2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9 2.9-6Z" />
    </svg>
  );
}
function IconShare({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 5.5 20 12l-7 6.5v-4C7 14.5 4.5 17 3 19c0-6 3.5-10 10-11V5.5Z" />
    </svg>
  );
}
function IconPlay({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="3" /><path d="m10 9 5 3-5 3V9Z" fill="currentColor" stroke="none" />
    </svg>
  );
}
function IconImage({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="m4 18 5.5-5.5 3 3L17 11l3 3" />
    </svg>
  );
}
function IconChevron({ className, dir }: { className?: string; dir: "left" | "right" }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dir === "left" ? <path d="m14.5 5.5-6.5 6.5 6.5 6.5" /> : <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />}
    </svg>
  );
}
function IconHistory({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.6 5.6A9 9 0 1 1 3 12" /><path d="M3 3v4h4" /><path d="M12 7.5V12l3 2" />
    </svg>
  );
}
function IconCopy({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
function IconAlert({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" /><path d="M12 7.5V13" /><path d="M12 16.2h.01" />
    </svg>
  );
}
function IconRefresh({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 3v4h-4" />
    </svg>
  );
}
function IconExternal({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 4h6v6" /><path d="M20 4 11 13" /><path d="M19 13.5V19a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V7a1.5 1.5 0 0 1 1.5-1.5H11" />
    </svg>
  );
}

/* ---------- clip pager (视频 tab) ---------- */

function ClipPager({
  record,
  onSaveClip,
  onCopyLink,
  savingKey,
  copiedKey,
  dlProgress,
  preparedMap,
}: {
  record: RecordView;
  onSaveClip: (record: RecordView, clip: ClipView, index: number) => void;
  onCopyLink: (key: string, url: string) => void;
  savingKey: string | null;
  copiedKey: string | null;
  dlProgress: Record<string, DlProgress>;
  preparedMap: Record<string, unknown>;
}) {
  const clips = record.clips;
  const [index, setIndex] = useState(0);
  const [durations, setDurations] = useState<Record<number, number>>({});
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    setIndex(0);
    setDurations({});
  }, [record.id]);

  const safeIndex = Math.min(index, Math.max(0, clips.length - 1));
  const clip = clips[safeIndex];
  if (!clip) return null;
  const copyKey = `clip-${safeIndex}`;
  const saveKey = `clip-${record.id}-${safeIndex}`;
  const duration = durations[safeIndex];

  return (
    <div>
      <div className="relative overflow-hidden rounded-2xl bg-black">
        <video
          ref={videoRef}
          key={`${record.id}-${safeIndex}`}
          controls
          playsInline
          preload="metadata"
          poster={clip.posterUrl ?? undefined}
          className="max-h-[60vh] w-full"
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d)) {
              setDurations((prev) => ({ ...prev, [safeIndex]: d }));
            }
          }}
        >
          <source src={relaySrc(clip.proxyUrl, clip.videoUrl)} type="video/mp4" />
        </video>
        {duration != null && (
          <span className="pointer-events-none absolute right-2.5 bottom-2.5 rounded-md bg-black/65 px-1.5 py-0.5 text-xs font-medium text-white">
            {fmtDuration(duration)}
          </span>
        )}
      </div>

      {/* Layout (2026-12-06 restyle, synced from Space): the pager
          is lightweight navigation, not an action button — a slim
          centered row (~36px) between the player and the download
          button: two 32px round buttons + the 1 / N counter, no
          capsule. The download button keeps the full width like the
          main video button, so its 「下载中 N%」 label never wraps.
          Secondary actions sit in one three-column row under it,
          aligned with the plain video detail's row. */}
      <div className="mt-2 flex h-9 items-center justify-center gap-2">
        <button
          type="button"
          aria-label="上一段"
          disabled={safeIndex === 0}
          onClick={() => setIndex(safeIndex - 1)}
          className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-30 active:bg-[var(--surface-2)]"
        >
          <IconChevron dir="left" className="h-4 w-4" />
        </button>
        <span className="min-w-10 text-center text-sm font-semibold tabular-nums">
          {safeIndex + 1}<span className="text-[var(--dim)]"> / {clips.length}</span>
        </span>
        <button
          type="button"
          aria-label="下一段"
          disabled={safeIndex >= clips.length - 1}
          onClick={() => setIndex(safeIndex + 1)}
          className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-30 active:bg-[var(--surface-2)]"
        >
          <IconChevron dir="right" className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-2">
        <button
          type="button"
          onClick={() => onSaveClip(record, clip, safeIndex)}
          disabled={savingKey === saveKey}
          className="btn-duotone relative flex h-11 w-full items-center justify-center gap-1.5 overflow-hidden rounded-full bg-[var(--accent)] text-sm font-bold text-black transition disabled:opacity-50"
        >
          {savingKey === saveKey && (
            <ButtonProgressFill progress={dlProgress[`dl:${clip.videoUrl}`]} />
          )}
          <span className="relative inline-flex items-center gap-1.5 whitespace-nowrap">
            <IconDownload className="h-4 w-4" /> {savingKey === saveKey ? dlLabel(dlProgress[`dl:${clip.videoUrl}`]) : preparedMap[saveKey] ? "保存" : "下载视频"}
          </span>
        </button>
        <div className="mt-2 grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => onCopyLink(copyKey, clip.videoUrl)}
            className="inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
          >
            <IconCopy className="h-4 w-4 shrink-0" />
            <span className="inline-block min-w-[4em] text-center">{copiedKey === copyKey ? "已复制" : "复制链接"}</span>
          </button>
          {record.musicUrl ? (
            <a
              href={relaySrc(record.musicProxyUrl, record.musicUrl)}
              download
              className="inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
            >
              <IconMusic className="h-4 w-4 shrink-0" /> 背景音乐
            </a>
          ) : (
            <span className="inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm text-[var(--dim)] opacity-50">
              <IconMusic className="h-4 w-4 shrink-0" /> 无音乐
            </span>
          )}
          <a
            href={record.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
          >
            <IconExternal className="h-4 w-4 shrink-0" /> 打开原帖
          </a>
        </div>
      </div>
    </div>
  );
}

/* ---------- image cell (图片 tab) ---------- */

function ImageCell({
  record,
  url,
  index,
  saving,
  prepared,
  disabled,
  onSave,
  onNeedRepair,
}: {
  record: RecordView;
  url: string;
  index: number;
  saving: boolean;
  prepared: boolean;
  disabled: boolean;
  onSave: () => void;
  onNeedRepair: (record: RecordView) => Promise<unknown>;
}) {
  const [src, setSrc] = useState(url);
  const [bust, setBust] = useState(0);
  const [failed, setFailed] = useState(false);
  const repairTriedRef = useRef(false);

  useEffect(() => {
    setSrc(url);
    setBust(0);
    setFailed(false);
    repairTriedRef.current = false;
  }, [url, record.id]);

  const displaySrc =
    bust > 0 ? `${src}${src.includes("?") ? "&" : "?"}cb=${bust}` : src;

  const handleError = () => {
    if (!repairTriedRef.current) {
      // First failure: ask the server to re-parse this post — signed
      // image URLs expire, and the record then re-renders with fresh
      // proxy URLs. If the URL comes back unchanged, retry the same
      // one cache-busted.
      repairTriedRef.current = true;
      void onNeedRepair(record).then(() => {
        setBust((b) => b + 1);
      });
    } else {
      setFailed(true);
    }
  };

  const retry = () => {
    setFailed(false);
    repairTriedRef.current = false;
    void onNeedRepair(record);
    setBust((b) => b + 1);
  };

  return (
    <figure className="overflow-hidden rounded-2xl bg-[var(--surface-2)]">
      {failed ? (
        <div className="flex aspect-[3/4] w-full flex-col items-center justify-center gap-2 px-3 text-center">
          <IconImage className="h-8 w-8 text-[var(--dim)]" />
          <p className="text-xs text-[var(--dim)]">第 {index + 1} 张加载失败</p>
          <button
            type="button"
            onClick={retry}
            className="inline-flex h-9 items-center rounded-full border border-[var(--border)] px-3.5 text-xs font-medium active:bg-[var(--border)]"
          >
            重新加载
          </button>
        </div>
      ) : (
        <img
          src={displaySrc}
          alt={`第 ${index + 1} 张图片`}
          loading="lazy"
          onError={handleError}
          className="aspect-[3/4] w-full object-cover"
        />
      )}
      <button
        type="button"
        onClick={onSave}
        disabled={saving || disabled}
        className={`flex h-11 w-full items-center justify-center gap-1.5 border-t border-[var(--border)] text-sm font-medium active:bg-[var(--border)] disabled:opacity-50 ${
          prepared ? "bg-[rgba(37,244,238,0.15)] font-bold text-[var(--accent)]" : ""
        }`}
      >
        <IconDownload className="h-4 w-4" />
        {prepared ? "保存" : saving ? "保存中…" : `保存第 ${index + 1} 张`}
      </button>
    </figure>
  );
}

/* ---------- parse progress ---------- */

/**
 * Staged progress while a parse runs. The stages follow the server's
 * actual pipeline (resolve link → fetch clips/images → build result),
 * advanced by elapsed time, with a live second counter so a slow
 * upstream never looks like a frozen page.
 */
function ParseProgress() {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsed((Date.now() - started) / 1000);
    }, 200);
    return () => window.clearInterval(timer);
  }, []);
  const stage =
    elapsed < 2.5
      ? "正在解析链接，识别作品…"
      : elapsed < 8
        ? "正在获取视频片段和图片…"
        : "正在整理封面和图片，马上就好…";
  return (
    <div role="status" className="mt-3 text-center">
      <p className="text-sm text-[var(--dim)]">{stage}</p>
      <p className="mt-1 text-xs text-[var(--dim)] tabular-nums">
        已用 {elapsed.toFixed(1)} 秒
      </p>
    </div>
  );
}

/* ---------- history loading skeleton ---------- */

function HistorySkeletonCard({ index }: { index: number }) {
  // Vary title widths so the list doesn't look like identical stamped rows.
  const titleWidths = ["w-[92%]", "w-[78%]", "w-[86%]", "w-[70%]"];
  const metaWidths = ["w-[62%]", "w-[54%]", "w-[68%]", "w-[48%]"];
  const titleW = titleWidths[index % titleWidths.length];
  const metaW = metaWidths[index % metaWidths.length];
  return (
    <li
      aria-hidden="true"
      className="rounded-3xl bg-[var(--surface)] p-3"
      style={{ opacity: 1 - index * 0.12, "--shimmer-delay": `${index * 0.18}s` } as CSSProperties}
    >
      <div className="flex w-full items-center gap-3">
        <div className="skeleton-block h-16 w-12 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1 space-y-2 py-0.5">
          <div className={`skeleton-block h-3.5 rounded-full ${titleW}`} />
          <div className="skeleton-block h-3.5 w-[46%] rounded-full" />
          <div className={`skeleton-block h-2.5 rounded-full ${metaW}`} />
          <div className="skeleton-block h-2.5 w-[82%] rounded-full opacity-70" />
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2 border-t border-[var(--border)] pt-3">
        <div className="skeleton-block h-10 flex-1 rounded-full" />
        <div className="skeleton-block h-10 w-28 shrink-0 rounded-full" />
        <div className="skeleton-block h-10 w-10 shrink-0 rounded-full" />
      </div>
    </li>
  );
}

function HistoryError({
  onRetry,
  isRetrying,
  onBack,
}: {
  onRetry: () => void;
  isRetrying: boolean;
  onBack: () => void;
}) {
  return (
    <div
      role="alert"
      className="history-error-card mt-4 rounded-3xl border border-[rgba(254,44,85,0.22)] bg-[var(--surface)] px-5 py-9 text-center"
    >
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[rgba(254,44,85,0.12)] text-[#ff6b8a] ring-1 ring-inset ring-[rgba(254,44,85,0.28)]">
        <IconAlert className="h-7 w-7" />
      </div>
      <h3 className="mt-4 text-base font-semibold">历史加载失败</h3>
      <p className="mx-auto mt-1.5 max-w-[280px] text-sm leading-relaxed text-[var(--dim)]">
        网络或服务暂时异常，记录没有丢失，检查网络后重试即可恢复。
      </p>
      <div className="mt-6 flex items-center justify-center gap-2">
        <button
          type="button"
          onClick={onRetry}
          disabled={isRetrying}
          aria-label="重试加载历史"
          className="btn-duotone inline-flex h-11 w-[136px] shrink-0 items-center justify-center gap-2 rounded-full bg-[var(--accent)] text-sm font-bold text-black transition disabled:opacity-60"
        >
          <IconRefresh className={`h-4 w-4 shrink-0 ${isRetrying ? "animate-spin" : ""}`} />
          <span className="inline-block min-w-[4em] text-center">
            {isRetrying ? "重试中…" : "点击重试"}
          </span>
        </button>
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-11 shrink-0 items-center justify-center rounded-full border border-[var(--border)] px-5 text-sm font-medium active:bg-[var(--surface-2)]"
        >
          返回解析
        </button>
      </div>
      <p className="mt-4 text-xs text-[var(--dim)]">如果多次重试仍失败，稍等片刻再进历史页</p>
    </div>
  );
}

function HistoryLoading() {
  return (
    <div role="status" aria-label="正在加载解析历史" className="mt-4">
      <div className="flex items-center justify-center gap-2.5 pb-1 pt-1">
        <span className="flex items-end gap-1" aria-hidden="true">
          <span className="skeleton-dot block h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
          <span className="skeleton-dot block h-1.5 w-1.5 rounded-full bg-[var(--accent-red)]" />
          <span className="skeleton-dot block h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
        </span>
        <p className="text-sm text-[var(--dim)]">正在加载解析历史</p>
      </div>
      <ul className="mt-3 space-y-2">
        {[0, 1, 2, 3].map((i) => (
          <HistorySkeletonCard key={i} index={i} />
        ))}
      </ul>
    </div>
  );
}

/* ---------- full caption textbox ---------- */

function CaptionTextBox({
  id,
  title,
  rows: rowsProp,
}: {
  id: string;
  title: string;
  rows?: number;
}) {
  const lineBreaks = title.split("\n").length - 1;
  const estimatedRows = Math.ceil(title.length / 28) + lineBreaks;
  const rows = rowsProp ?? Math.min(12, Math.max(4, estimatedRows));
  return (
    <textarea
      id={id}
      readOnly
      value={title}
      rows={rows}
      aria-label="完整文案"
      onFocus={(e) => e.currentTarget.select()}
      className="w-full resize-y rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-3 text-sm leading-relaxed text-[var(--text)] outline-none selection:bg-[rgba(37,244,238,0.25)] focus:border-[var(--accent)]"
    />
  );
}

/* ---------- full caption block (textbox + the one copy button under it) ---------- */

function CaptionBlock({
  record,
  copied,
  onCopy,
  copyClassName = "h-10",
}: {
  record: RecordView;
  copied: boolean;
  onCopy: () => void;
  // Height of the copy button. The images page passes "h-11" so its
  // copy button matches that page's secondary-button spec; the video
  // page keeps the default.
  copyClassName?: string;
}) {
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
        <label htmlFor={`full-caption-${record.id}`} className="text-sm font-medium">
          完整文案
        </label>
        <span className="text-xs text-[var(--dim)]">
          {record.title.length} 字 · 点击框内可全选
        </span>
      </div>
      <CaptionTextBox id={`full-caption-${record.id}`} title={record.title} />
      <button
        type="button"
        onClick={onCopy}
        className={`mt-2.5 inline-flex ${copyClassName} w-full items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]`}
      >
        <IconCopy className="h-4 w-4 shrink-0" />
        <span className="inline-block min-w-[4em] text-center">{copied ? "已复制" : "复制文案"}</span>
      </button>
    </div>
  );
}

/* ---------- app ---------- */

type ResultTab = "video" | "images";
type PreviewMode = "video" | "audio";

export function App() {
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [result, setResult] = useState<RecordView | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [fileError, setFileError] = useState<{ id: number; msg: string } | null>(null);
  // Files fetched and staged on their buttons, awaiting the
  // 「保存」 tap that delivers them via the system share sheet.
  const [preparedMap, setPreparedMap] = useState<Record<string, PreparedSave>>({});
  const [downloadingId, setDownloadingId] = useState<number | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savingAll, setSavingAll] = useState(false);
  const [dlProgress, setDlProgress] = useState<Record<string, DlProgress>>({});
  // The URL a record's in-flight video download is actually fetching.
  // History rows are persisted without media URLs (stripped before
  // storage — see api.ts), so their own videoUrl is null and cannot
  // key the progress lookup; the download registers the fresh URL it
  // re-parsed here, keyed by record id, for the history button.
  const [dlUrlById, setDlUrlById] = useState<Record<number, string>>({});
  // Blobs already fetched in this page session, keyed by URL: tapping
  // download again re-saves from memory instead of re-transferring.
  const blobCacheRef = useRef(new Map<string, Blob>());
  const [tab, setTab] = useState<ResultTab>("video");
  // Video-result preview: the video player, or — after tapping
  // 「背景音乐」 — the audio preview in the same spot. Reset to
  // "video" whenever a (different) record is opened.
  const [previewMode, setPreviewMode] = useState<PreviewMode>("video");
  const [confirmClear, setConfirmClear] = useState(false);
  const [view, setView] = useState<"home" | "history">("home");

  const history = useQuery({
    queryKey: ["history"],
    queryFn: () => api.listHistory({ limit: 100 }),
  });

  const openResult = (record: RecordView) => {
    setResult(record);
    setFileError(null);
    setPreviewMode("video");
    setTab(record.kind === "images" && record.clips.length === 0 ? "images" : "video");
  };

  const openFromHistory = (record: RecordView) => {
    // Bring the link this record was parsed from back into the parse
    // box, so it can be re-parsed or copied straight from there.
    setInput(record.sourceUrl);
    setInputError(null);
    setParseError(null);
    openResult(record);
    setView("home");
    window.scrollTo({ top: 0, behavior: "smooth" });
    // History records are stored without any media URLs (stripped
    // before persisting — see api.ts), so a record opened from history
    // has nothing playable yet. Re-parse it right away through the
    // existing repair path so fresh media lands in place, instead of
    // leaving the user on an empty result page.
    const hasMedia =
      record.kind === "images"
        ? record.images.length > 0 || record.clips.length > 0
        : Boolean(record.videoUrl);
    if (!hasMedia) {
      void repairImages(record).then((fresh) => {
        if (!fresh) {
          setParseError("自动重新解析失败，点上方「解析并预览」可重试");
        } else {
          // The stripped history record had no clips, so openResult
          // defaulted to the images tab; now that fresh media is in,
          // re-apply the same default-tab rule (only on this
          // history-open auto-repair path — manual repairs elsewhere
          // must not yank the user's current tab).
          setTab(fresh.kind === "images" && fresh.clips.length === 0 ? "images" : "video");
        }
      });
    }
  };

  const parse = useMutation({
    mutationFn: (text: string) => api.parseVideo({ text }),
    onSuccess: (data) => {
      openResult(data.record);
      setParseError(null);
      queryClient.invalidateQueries({ queryKey: ["history"] });
    },
    onError: (error) => {
      setParseError(error instanceof Error ? error.message : "解析失败，请重试");
    },
  });

  /**
   * Single streaming fetch, speed first (final spec, 2026-12-05):
   * one fetch, body read chunk-by-chunk in a single pass — never
   * split into ranged/chunked requests. Bytes are counted as they
   * arrive and the progress is reported coarsely (on percent / 0.1MB
   * / 300ms changes) onto the download button itself via dlProgress.
   * The finished blob is cached in memory for this page session, so
   * staging the same item again does not re-transfer it. This only
   * FETCHES — delivery (share sheet on touch devices, anchor
   * download on desktop) is deliverFetched / deliverPrepared's job.
   * Returns the blob, or null on failure.
   */
  const streamFetch = async (key: string, url: string): Promise<Blob | null> => {
    const cached = blobCacheRef.current.get(url);
    if (cached) {
      return cached;
    }
    const startedAt = Date.now();
    const setProgress = (received: number, total: number | null) => {
      setDlProgress((prev) => ({
        ...prev,
        [key]: {
          received,
          total,
          elapsedSec: (Date.now() - startedAt) / 1000,
        },
      }));
    };
    // Ticker so the elapsed-seconds label keeps moving even while a
    // chunk is in flight (only matters when the total is unknown).
    const ticker = window.setInterval(() => {
      setDlProgress((prev) => {
        const cur = prev[key];
        if (!cur || cur.total) return prev;
        return {
          ...prev,
          [key]: { ...cur, elapsedSec: (Date.now() - startedAt) / 1000 },
        };
      });
    }, 500);
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const totalHeader = Number(res.headers.get("content-length"));
      const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;
      const contentType = res.headers.get("content-type") ?? "";
      if (!res.body) {
        const blob = await res.blob();
        if (blob.size === 0) return null;
        blobCacheRef.current.set(url, blob);
        return blob;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      let lastShownPct = -1;
      let lastShownTenthMB = -1;
      let lastShownAt = 0;
      setProgress(0, total);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value);
        received += value.byteLength;
        const pct = total ? Math.floor((received / total) * 100) : -1;
        const tenthMB = Math.floor(received / 104_858);
        const now = Date.now();
        // Coarse real updates only — a jumpy label is fine, a slow
        // download is not; never throttle the transfer itself.
        if (
          pct !== lastShownPct ||
          tenthMB !== lastShownTenthMB ||
          now - lastShownAt >= 300
        ) {
          lastShownPct = pct;
          lastShownTenthMB = tenthMB;
          lastShownAt = now;
          setProgress(received, total);
        }
      }
      if (received === 0) return null;
      const blob = new Blob(chunks as BlobPart[], {
        type: contentType || "application/octet-stream",
      });
      blobCacheRef.current.set(url, blob);
      return blob;
    } catch {
      return null;
    } finally {
      window.clearInterval(ticker);
      setDlProgress((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const fetchBlob = async (url: string): Promise<Blob | null> => {
    // Keyed by URL so the button that started it shows its progress.
    return streamFetch(`dl:${url}`, url);
  };

  /** Progress lookup for a fetch started via fetchBlob. */
  const urlProgress = (url: string | null): DlProgress | undefined =>
    url ? dlProgress[`dl:${url}`] : undefined;

  /** Progress for a history row's download button: the row itself
   *  carries no videoUrl (stripped in storage), so fall back to the
   *  fresh URL the in-flight download registered for this record. */
  const historyDlProgress = (r: RecordView): DlProgress | undefined =>
    urlProgress(dlUrlById[r.id] ?? r.videoUrl);

  /* ---------- staged delivery (fetch once, save on the next tap) ---------- */

  /** Browser-download delivery, one anchor click per file. Only used
   *  where that is the right outcome: desktop, or as the share
   *  sheet's fallback. The staged state is kept afterwards — the
   *  button stays 「保存」 and another tap delivers again. */
  const finishWithAnchor = (p: PreparedSave) => {
    p.files.forEach((f, i) => {
      window.setTimeout(() => {
        const objUrl = URL.createObjectURL(f.blob);
        triggerDownload(objUrl, f.filename);
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 60_000);
      }, i * 350);
    });
  };

  const stagePrepared = (p: PreparedSave) => {
    // Merge per key — never replace the whole map, or an item staged
    // earlier would lose its 「保存」 state.
    setPreparedMap((cur) => ({ ...cur, [p.key]: p }));
  };

  /** Routes a freshly fetched file: touch devices stage it for the
   *  save-button tap (share sheet → photo library); desktop
   *  downloads it right away. */
  const deliverFetched = (p: PreparedSave) => {
    if (isTouchDevice()) {
      stagePrepared(p);
    } else {
      finishWithAnchor(p);
    }
  };

  /**
   * The 「保存」 tap handler. NOT async up to the share call:
   * the Files are built and `navigator.share` is invoked
   * synchronously inside the tap, while the gesture's activation is
   * alive — that is what makes the iOS system sheet actually open,
   * with 「存储视频」/「存储图像」 writing straight to the photo
   * library. The promise only reports on the sheet itself: resolving
   * does NOT prove the file reached the library, so no "已保存"
   * claim is shown and the button stays 「保存」; dismissing
   * the sheet (AbortError) is silent too — no prompt either way.
   * (Deliberate deviation from the Space version, which showed
   * 「已取消保存」; the user asked for no prompt on cancel.)
   */
  const deliverPrepared = (p: PreparedSave) => {
    const files = p.files.map(
      (f) =>
        new File([f.blob], f.filename, {
          type: f.blob.type || "application/octet-stream",
        }),
    );
    let canShareFiles = false;
    try {
      canShareFiles =
        typeof navigator.share === "function" &&
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files });
    } catch {
      canShareFiles = false;
    }
    if (!canShareFiles) {
      finishWithAnchor(p);
      return;
    }
    navigator.share({ files }).then(
      () => {
        // Sheet closed. Whether the file actually landed in the
        // library is unknowable from the page, so nothing is claimed
        // either way — and a cancel is deliberately silent too (the
        // user asked for no prompt); the button simply stays
        // 「保存」 for another tap.
      },
      (error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") {
          // User dismissed the sheet: no prompt, nothing changes.
        } else {
          finishWithAnchor(p);
        }
      },
    );
  };

  const applyRefreshed = (freshRecord: RecordView) => {
    setResult((current) =>
      current?.id === freshRecord.id ? freshRecord : current,
    );
    queryClient.invalidateQueries({ queryKey: ["history"] });
    return freshRecord;
  };

  const refreshMedia = async (record: RecordView) => {
    const fresh = await api.refreshMedia({ id: record.id });
    return applyRefreshed(fresh.record);
  };

  // Re-parse a record so its still images come back at fresh proxy
  // URLs (the image proxy strips JPEG ICC profiles server-side).
  // Deduped per record so several broken thumbnails firing onError
  // at once share a single repair.
  const repairRef = useRef<{ id: number; promise: Promise<RecordView> } | null>(null);
  const [repairing, setRepairing] = useState(false);
  const repairImages = async (record: RecordView): Promise<RecordView | null> => {
    if (repairRef.current?.id === record.id) {
      try {
        return await repairRef.current.promise;
      } catch {
        return null;
      }
    }
    const promise = refreshMedia(record);
    repairRef.current = { id: record.id, promise };
    setRepairing(true);
    try {
      return await promise;
    } catch {
      return null;
    } finally {
      if (repairRef.current?.promise === promise) repairRef.current = null;
      setRepairing(false);
    }
  };

  /**
   * Fetches one media file's blob, keeping the button's progress
   * keyed to the original URL: try the CDN directly first (fastest
   * when it happens to allow it), then the same-origin relay — the
   * douyinvod hosts send no CORS headers, so the direct fetch
   * usually rejects even for a perfectly fresh link, and the relay
   * is what actually delivers the bytes.
   */
  const fetchMediaBlob = async (
    url: string,
    proxyUrl?: string | null,
  ): Promise<Blob | null> => {
    const direct = await fetchBlob(url);
    if (direct) return direct;
    return streamFetch(`dl:${url}`, relaySrc(proxyUrl, url));
  };

  const downloadVideo = async (record: RecordView) => {
    // Second tap on this button, now labelled 「保存」: deliver
    // the staged file. deliverPrepared runs before any await so the
    // share call stays inside this tap's gesture activation.
    const staged = preparedMap[`video-${record.id}`];
    if (staged) {
      deliverPrepared(staged);
      return;
    }
    if (downloadingId != null) return;
    setDownloadingId(record.id);
    setFileError(null);
    // History records are persisted without any media URL (stripped
    // before storage — see api.ts), so a download started from the
    // history page has no videoUrl yet: re-parse from the record's
    // source link first and download the fresh URL instead of
    // silently doing nothing.
    let target = record;
    if (!target.videoUrl) {
      try {
        target = await refreshMedia(record);
      } catch (error) {
        setFileError({
          id: record.id,
          msg: error instanceof Error ? error.message : "重新解析失败，请重试",
        });
        setDownloadingId(null);
        return;
      }
      if (!target.videoUrl) {
        setFileError({
          id: record.id,
          msg: "重新解析失败，视频可能已被删除或设为私密",
        });
        setDownloadingId(null);
        return;
      }
    }
    const videoUrl = target.videoUrl;
    setDlUrlById((prev) => ({ ...prev, [record.id]: videoUrl }));
    // Show the button's progress from the first frame (Space
    // version): the total is the record's known size, so the label
    // reads 「下载中 0%」 while the first request is still connecting
    // instead of a bare 「下载中…」 until the first bytes land.
    setDlProgress((prev) => ({
      ...prev,
      [`dl:${videoUrl}`]: {
        received: 0,
        total: target.sizeBytes ?? record.sizeBytes,
        elapsedSec: 0,
      },
    }));
    const filename = `${baseName(target.title, target.awemeId)}.mp4`;
    let blob = await fetchMediaBlob(videoUrl, target.videoProxyUrl);
    if (!blob) {
      // Signed CDN URLs expire; ask the server for a fresh one and retry once.
      try {
        const fresh = await refreshMedia(target);
        if (fresh.videoUrl) {
          setDlUrlById((prev) => ({ ...prev, [record.id]: fresh.videoUrl as string }));
          blob = await fetchMediaBlob(fresh.videoUrl, fresh.videoProxyUrl);
        }
      } catch (error) {
        setFileError({
          id: record.id,
          msg: error instanceof Error ? error.message : "下载失败，请重试",
        });
        setDownloadingId(null);
        return;
      }
    }
    if (blob) {
      deliverFetched({
        key: `video-${record.id}`,
        recordId: record.id,
        files: [{ blob, filename }],
        label: "视频",
      });
    } else {
      setFileError({
        id: record.id,
        msg: "下载失败，视频地址可能已失效，请重新解析一次",
      });
    }
    setDownloadingId(null);
  };

  /**
   * The audio-mode twin of downloadVideo: same fetch → stage →
   * 「保存」 pipeline (via fetchMediaBlob, so the music goes through
   * the same-origin relay when the CDN refuses a direct fetch), but
   * staged under its own `music-${id}` key so the video's staged
   * state is never displaced — switching preview modes back and
   * forth keeps both. The music's size is unknown (the record's
   * sizeBytes is the VIDEO's), so progress starts with a null total
   * and the button label runs on elapsed seconds until the fetch
   * itself reports a real total.
   */
  const downloadMusic = async (record: RecordView) => {
    // Second tap on this button, now labelled 「保存」: deliver the
    // staged file synchronously inside the gesture, as in
    // downloadVideo.
    const staged = preparedMap[`music-${record.id}`];
    if (staged) {
      deliverPrepared(staged);
      return;
    }
    if (downloadingId != null || !record.musicUrl) return;
    setDownloadingId(record.id);
    setFileError(null);
    setDlProgress((prev) => ({
      ...prev,
      [`dl:${record.musicUrl}`]: {
        received: 0,
        total: null,
        elapsedSec: 0,
      },
    }));
    let blob = await fetchMediaBlob(record.musicUrl, record.musicProxyUrl);
    if (!blob) {
      // Signed CDN URLs expire; ask the server for a fresh one and retry once.
      try {
        const fresh = await refreshMedia(record);
        if (fresh.musicUrl) {
          blob = await fetchMediaBlob(fresh.musicUrl, fresh.musicProxyUrl);
        }
      } catch (error) {
        setFileError({
          id: record.id,
          msg: error instanceof Error ? error.message : "下载失败，请重试",
        });
        setDownloadingId(null);
        return;
      }
    }
    if (blob) {
      deliverFetched({
        key: `music-${record.id}`,
        recordId: record.id,
        files: [
          {
            blob,
            filename: `${baseName(record.title, record.awemeId)}-背景音乐.${audioExt(blob.type)}`,
          },
        ],
        label: "背景音乐",
      });
    } else {
      setFileError({
        id: record.id,
        msg: "下载失败，音乐地址可能已失效，请重新解析一次",
      });
    }
    setDownloadingId(null);
  };

  const saveClip = async (record: RecordView, clip: ClipView, index: number) => {
    const key = `clip-${record.id}-${index}`;
    // Second tap (button now 「保存」): deliver synchronously
    // inside the gesture, as in downloadVideo.
    const staged = preparedMap[key];
    if (staged) {
      deliverPrepared(staged);
      return;
    }
    if (savingKey != null) return;
    setSavingKey(key);
    setFileError(null);
    const filename = `${baseName(record.title, record.awemeId)}-视频${index + 1}.mp4`;
    let blob = await fetchMediaBlob(clip.videoUrl, clip.proxyUrl);
    if (!blob) {
      try {
        const fresh = await refreshMedia(record);
        const freshClip = fresh.clips[index];
        if (freshClip?.videoUrl) {
          blob = await fetchMediaBlob(freshClip.videoUrl, freshClip.proxyUrl);
        }
      } catch (error) {
        setFileError({
          id: record.id,
          msg: error instanceof Error ? error.message : "保存失败，请重试",
        });
      }
    }
    if (blob) {
      deliverFetched({
        key,
        recordId: record.id,
        files: [{ blob, filename }],
        label: `第 ${index + 1} 段视频`,
      });
    } else {
      setFileError({ id: record.id, msg: "保存失败，这段视频的地址可能已失效，请重新解析一次" });
    }
    setSavingKey(null);
  };

  const saveImage = async (record: RecordView, url: string, index: number) => {
    const key = `image-${record.id}-${index}`;
    // Second tap (button now 「保存」): deliver synchronously
    // inside the gesture, as in downloadVideo.
    const staged = preparedMap[key];
    if (staged) {
      deliverPrepared(staged);
      return;
    }
    if (savingKey != null) return;
    setSavingKey(key);
    setFileError(null);
    const blob = await fetchBlob(url);
    if (blob) {
      deliverFetched({
        key,
        recordId: record.id,
        files: [
          {
            blob,
            filename: `${baseName(record.title, record.awemeId)}-${index + 1}.${imageExt(blob.type)}`,
          },
        ],
        label: `第 ${index + 1} 张图片`,
      });
    } else {
      setFileError({ id: record.id, msg: `第 ${index + 1} 张图片保存失败，请重试` });
    }
    setSavingKey(null);
  };

  const saveAllImages = async (record: RecordView) => {
    const key = `images-all-${record.id}`;
    // Second tap (button now 「保存」): one share sheet
    // delivers every staged image at once.
    const staged = preparedMap[key];
    if (staged) {
      deliverPrepared(staged);
      return;
    }
    if (savingAll || savingKey != null) return;
    setSavingAll(true);
    setFileError(null);
    const files: PreparedFile[] = [];
    let failed = 0;
    for (const [i, url] of record.images.entries()) {
      const blob = await fetchBlob(url);
      if (blob) {
        files.push({
          blob,
          filename: `${baseName(record.title, record.awemeId)}-${i + 1}.${imageExt(blob.type)}`,
        });
      } else {
        failed += 1;
      }
    }
    if (files.length > 0) {
      deliverFetched({
        key,
        recordId: record.id,
        files,
        label: `${files.length} 张图片`,
      });
    }
    if (failed > 0) {
      setFileError({ id: record.id, msg: `${failed} 张图片下载失败，可以在图片里逐张保存` });
    }
    setSavingAll(false);
  };

  const deleteRecord = useMutation({
    mutationFn: (id: number) => api.deleteRecord({ id }),
    onSuccess: (_data, id) => {
      if (result?.id === id) setResult(null);
      queryClient.invalidateQueries({ queryKey: ["history"] });
    },
    onError: (error) => {
      setParseError(error instanceof Error ? error.message : "删除失败，请重试");
    },
  });

  const clearHistory = useMutation({
    mutationFn: () => api.clearHistory({}),
    onSuccess: () => {
      setResult(null);
      setConfirmClear(false);
      setPreparedMap({});
      queryClient.invalidateQueries({ queryKey: ["history"] });
    },
  });

  const clearCancelRef = useRef<HTMLButtonElement>(null);

  // Clear-all dialog: Esc closes it (never while a clear is in flight)
  // and focus starts on 「取消」 so a stray tap/Enter cannot confirm.
  useEffect(() => {
    if (!confirmClear) return;
    clearCancelRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !clearHistory.isPending) setConfirmClear(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmClear, clearHistory.isPending]);

  const submitParse = () => {
    if (!input.trim()) {
      setInputError("先粘贴抖音分享链接或整段分享文案");
      return;
    }
    setInputError(null);
    setParseError(null);
    parse.mutate(input);
  };

  const pasteFromClipboard = async () => {
    const focusInput = () => document.getElementById("share-input")?.focus();
    // iOS WebKit never lets web pages read the clipboard via code, no
    // matter what system/app permission the user granted — so a failed
    // read there is not a permission problem. Point at the system paste
    // callout (long-press the input) instead of sending the user to
    // permission settings, which is a dead end.
    const isIOS =
      /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    // Some webviews (notably iOS) don't expose the async clipboard API
    // at all — say so plainly instead of failing silently.
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      focusInput();
      setInputError("当前浏览器不支持一键粘贴，请长按输入框手动粘贴");
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        setInput(text);
        setInputError(null);
        setParseError(null);
        focusInput();
      } else {
        setInputError("剪贴板是空的，先在抖音里点「分享 → 复制链接」");
      }
    } catch {
      focusInput();
      setInputError(
        isIOS
          ? "iPhone 不支持一键粘贴，请长按输入框粘贴"
          : "读不到剪贴板，请长按输入框手动粘贴",
      );
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const records = history.data?.records ?? [];
  const isImages = result?.kind === "images";
  const hasClips = (result?.clips.length ?? 0) > 0;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <main className="mx-auto w-full max-w-3xl px-4 pb-10">
        {/* Title */}
        {view === "home" && (
          <header className="pt-8 pb-5">
            <h1 className="font-display duotone-shadow text-4xl font-black leading-tight">
              抖音视频下载
            </h1>
            <p className="mt-2 text-sm text-[var(--dim)]">
              粘贴分享链接，拿无水印原片 · 图文和实况图文也能下：图片逐张存，动态片段逐段存
            </p>
            <button
              type="button"
              onClick={() => {
                setView("history");
                setConfirmClear(false);
                window.scrollTo({ top: 0 });
              }}
              className="mt-4 inline-flex h-10 items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm font-medium active:bg-[var(--surface-2)]"
            >
              <IconHistory className="h-4 w-4" />
              解析历史
              {records.length > 0 && (
                <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-bold leading-none text-black">
                  {records.length}
                </span>
              )}
              <IconChevron dir="right" className="h-4 w-4 text-[var(--dim)]" />
            </button>
          </header>
        )}

        {/* Parse deck */}
        {view === "home" && (
        <section aria-label="解析" className="rounded-3xl bg-[var(--surface)] p-4">
          <label htmlFor="share-input" className="text-sm font-medium">
            抖音分享链接
          </label>
          <textarea
            id="share-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            rows={3}
            placeholder="把抖音「分享 → 复制链接」的整段文案粘贴到这里"
            className="mt-2 w-full resize-none rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-3 text-base outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
          />
          {inputError && (
            <p role="alert" className="mt-2 text-sm text-[var(--accent-red)]">{inputError}</p>
          )}
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={pasteFromClipboard}
              className="inline-flex h-10 items-center gap-1.5 rounded-full border border-[var(--border)] px-4 text-sm font-medium active:bg-[var(--surface-2)]"
            >
              <IconPaste className="h-4 w-4" /> 粘贴
            </button>
            {input && (
              <button
                type="button"
                onClick={() => { setInput(""); setInputError(null); }}
                className="inline-flex h-10 items-center rounded-full px-3 text-sm text-[var(--dim)] active:bg-[var(--surface-2)]"
              >
                清空
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={submitParse}
            disabled={parse.isPending}
            className="btn-duotone mt-4 flex h-13 w-full items-center justify-center rounded-full bg-[var(--accent)] py-3.5 text-base font-bold text-black transition disabled:opacity-50"
          >
            {parse.isPending ? "解析中…" : "解析并预览"}
          </button>
          {parse.isPending && <ParseProgress />}
          {parseError && (
            <p role="alert" className="mt-3 rounded-2xl bg-[rgba(254,44,85,0.12)] px-3 py-2.5 text-sm text-[#ff6b8a]">
              {parseError}
            </p>
          )}
        </section>
        )}

        {/* Result */}
        {view === "home" && result && (
          <section aria-label="解析结果" className="mt-5 rounded-3xl bg-[var(--surface)] p-4">
            <div className="flex gap-3">
              <StoredThumb
                recordId={result.id}
                kind="cover"
                src={result.coverUrl}
                alt="封面"
                className="h-28 w-21 shrink-0 rounded-2xl object-cover"
              />
              <div className="min-w-0 flex-1">
                <h2 className="line-clamp-2 text-base font-semibold leading-snug">
                  {result.title}
                </h2>
                <div className="mt-1.5 flex items-center gap-1.5 text-sm text-[var(--dim)]">
                  <StoredThumb
                    recordId={result.id}
                    kind="avatar"
                    src={result.authorAvatarUrl}
                    alt=""
                    className="h-5 w-5 shrink-0 rounded-full object-cover"
                  />
                  <span className="truncate">@{result.authorName}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--dim)]">
                  <span className="inline-flex items-center gap-1"><IconHeart className="h-3.5 w-3.5 text-[var(--accent-red)]" />{fmtCount(result.likeCount)}</span>
                  <span className="inline-flex items-center gap-1"><IconComment className="h-3.5 w-3.5" />{fmtCount(result.commentCount)}</span>
                  <span className="inline-flex items-center gap-1"><IconStar className="h-3.5 w-3.5 text-[#f5c518]" />{fmtCount(result.collectCount)}</span>
                  <span className="inline-flex items-center gap-1"><IconShare className="h-3.5 w-3.5" />{fmtCount(result.shareCount)}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {isImages ? (
                    <>
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs">
                        图文 · {result.images.length} 张图片
                      </span>
                      {hasClips && (
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs">
                          {result.clips.length} 段视频
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      {result.quality && (
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs">{result.quality}</span>
                      )}
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs">
                        时长 {fmtDuration(result.durationSec)}
                      </span>
                      {result.sizeStr && (
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs">{result.sizeStr}</span>
                      )}
                      {result.width && result.height && (
                        <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs">
                          {result.width}×{result.height}
                        </span>
                      )}
                    </>
                  )}
                  <span className="rounded-full bg-[rgba(37,244,238,0.15)] px-2 py-0.5 text-xs text-[var(--accent)]">
                    无水印
                  </span>
                </div>
              </div>
            </div>

            {fileError?.id === result.id && (
              <p role="alert" className="mt-3 text-sm text-[#ff6b8a]">{fileError.msg}</p>
            )}

            {!isImages && result.videoUrl && (
              <>
                {previewMode === "audio" && result.musicUrl ? (
                  <div className="mt-4 overflow-hidden rounded-2xl bg-black">
                    <div className="flex flex-col items-center gap-3 px-4 py-6">
                      <StoredThumb
                        recordId={result.id}
                        kind="cover"
                        src={result.coverUrl}
                        alt="封面"
                        className="h-36 w-36 rounded-2xl object-cover"
                      />
                      <p className="inline-flex items-center gap-1.5 text-sm text-white/70">
                        <IconMusic className="h-4 w-4" /> 背景音乐
                      </p>
                      <audio
                        key={`audio-${result.id}`}
                        controls
                        playsInline
                        preload="metadata"
                        src={relaySrc(result.musicProxyUrl, result.musicUrl)}
                        className="w-full"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="mt-4 overflow-hidden rounded-2xl bg-black">
                    <video
                      key={result.id}
                      controls
                      playsInline
                      preload="metadata"
                      poster={result.coverUrl ?? undefined}
                      className="max-h-[60vh] w-full"
                    >
                      <source src={relaySrc(result.videoProxyUrl, result.videoUrl)} type="video/mp4" />
                    </video>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() =>
                    previewMode === "audio"
                      ? void downloadMusic(result)
                      : void downloadVideo(result)
                  }
                  disabled={downloadingId === result.id}
                  className="btn-duotone relative mt-4 flex w-full items-center justify-center gap-2 overflow-hidden rounded-full bg-[var(--accent)] py-3.5 text-base font-bold text-black transition disabled:opacity-50"
                >
                  {downloadingId === result.id && (
                    <ButtonProgressFill
                      progress={urlProgress(previewMode === "audio" ? result.musicUrl : result.videoUrl)}
                    />
                  )}
                  <span className="relative inline-flex items-center gap-2">
                    <IconDownload className="h-5 w-5" />
                    {downloadingId === result.id
                      ? dlLabel(urlProgress(previewMode === "audio" ? result.musicUrl : result.videoUrl))
                      : previewMode === "audio"
                        ? preparedMap[`music-${result.id}`]
                          ? "保存"
                          : "下载背景音乐"
                        : preparedMap[`video-${result.id}`]
                          ? "保存"
                          : "下载无水印视频"}
                  </span>
                </button>

                <div className="mt-3 grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      previewMode === "audio"
                        ? void copyText("main-music", result.musicUrl ?? "")
                        : void copyText("main-video", result.videoUrl ?? "")
                    }
                    className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
                  >
                    <IconLink className="h-4 w-4 shrink-0" />
                    <span className="inline-block min-w-[4em] text-center">{copiedKey === (previewMode === "audio" ? "main-music" : "main-video") ? "已复制" : "复制直链"}</span>
                  </button>
                  {result.musicUrl ? (
                    <button
                      type="button"
                      onClick={() => setPreviewMode(previewMode === "audio" ? "video" : "audio")}
                      className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
                    >
                      {previewMode === "audio" ? (
                        <>
                          <IconPlay className="h-4 w-4" /> 视频
                        </>
                      ) : (
                        <>
                          <IconMusic className="h-4 w-4" /> 背景音乐
                        </>
                      )}
                    </button>
                  ) : (
                    <span className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm text-[var(--dim)] opacity-50">
                      <IconMusic className="h-4 w-4" /> 无音乐
                    </span>
                  )}
                  <a
                    href={result.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-11 items-center justify-center rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
                  >
                    打开原视频
                  </a>
                </div>

                <CaptionBlock
                  record={result}
                  copied={copiedKey === "caption-box"}
                  onCopy={() => void copyText("caption-box", result.title)}
                />
              </>
            )}

            {isImages && (
              <>
                {/* Tabs: 视频 / 图片 (文案已移到下方文案框，不再单设标题页) */}
                {hasClips && (
                  <div
                    role="tablist"
                    aria-label="图文内容"
                    className="mt-4 flex border-b border-[var(--border)]"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "video"}
                      onClick={() => setTab("video")}
                      className={`inline-flex h-11 flex-1 items-center justify-center gap-1.5 text-sm font-medium ${
                        tab === "video"
                          ? "border-b-2 border-[var(--accent)] text-[var(--accent)]"
                          : "text-[var(--dim)]"
                      }`}
                    >
                      <IconPlay className="h-4.5 w-4.5" /> 视频
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "images"}
                      onClick={() => setTab("images")}
                      className={`inline-flex h-11 flex-1 items-center justify-center gap-1.5 text-sm font-medium ${
                        tab === "images"
                          ? "border-b-2 border-[var(--accent)] text-[var(--accent)]"
                          : "text-[var(--dim)]"
                      }`}
                    >
                      <IconImage className="h-4.5 w-4.5" /> 图片
                    </button>
                  </div>
                )}

                <div className="mt-4">
                  {tab === "video" && hasClips && (
                    <ClipPager
                      record={result}
                      onSaveClip={(r, clip, i) => void saveClip(r, clip, i)}
                      onCopyLink={(key, url) => void copyText(key, url)}
                      savingKey={savingKey}
                      copiedKey={copiedKey}
                      dlProgress={dlProgress}
                      preparedMap={preparedMap}
                    />
                  )}

                  {tab === "images" && (
                    <div>
                      {/* Refresh is a utility, not a primary action:
                          a small button at the grid's top-right
                          instead of a full-width row sitting above
                          the main button. */}
                      <div className="mb-2 flex items-center justify-end">
                        <button
                          type="button"
                          onClick={() => void repairImages(result)}
                          disabled={repairing}
                          className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border)] px-3 text-xs font-medium text-[var(--dim)] active:bg-[var(--surface-2)] disabled:opacity-50"
                        >
                          <IconRefresh className="h-3.5 w-3.5" />
                          {repairing ? "刷新中…" : "刷新图片"}
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {result.images.map((url, i) => (
                          <ImageCell
                            key={`${result.id}-${i}`}
                            record={result}
                            url={url}
                            index={i}
                            saving={savingKey === `image-${result.id}-${i}`}
                            prepared={preparedMap[`image-${result.id}-${i}`] != null}
                            disabled={savingAll}
                            onSave={() => void saveImage(result, url, i)}
                            onNeedRepair={repairImages}
                          />
                        ))}
                      </div>
                      {/* The images page's one primary button (h-12
                          emphasized capsule spec), always rendered —
                          a single-image post gets a main action too. */}
                      <button
                        type="button"
                        onClick={() => void saveAllImages(result)}
                        disabled={savingAll || savingKey != null}
                        className="btn-duotone mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] text-base font-bold text-black transition disabled:opacity-50"
                      >
                        <IconDownload className="h-5 w-5" />
                        {preparedMap[`images-all-${result.id}`]
                          ? "保存"
                          : savingAll
                            ? "保存中…"
                            : `全部保存（${result.images.length} 张）`}
                      </button>
                    </div>
                  )}

                </div>

                {/* On the video tab this row lives inside ClipPager
                    as a three-column row (复制链接 / 背景音乐 /
                    打开原帖); here it serves the images tab (and
                    clip-less posts) as the two-column row. */}
                {!(tab === "video" && hasClips) && (
                <div className="mt-4 grid grid-cols-2 gap-2">
                  {result.musicUrl ? (
                    <a
                      href={relaySrc(result.musicProxyUrl, result.musicUrl)}
                      download
                      className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
                    >
                      <IconMusic className="h-4 w-4" /> 背景音乐
                    </a>
                  ) : (
                    <span className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm text-[var(--dim)] opacity-50">
                      <IconMusic className="h-4 w-4" /> 无音乐
                    </span>
                  )}
                  <a
                    href={result.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] text-sm font-medium active:bg-[var(--surface-2)]"
                  >
                    <IconExternal className="h-4 w-4 shrink-0" /> 打开原帖
                  </a>
                </div>
                )}

                <CaptionBlock
                  record={result}
                  copied={copiedKey === "caption-box"}
                  onCopy={() => void copyText("caption-box", result.title)}
                  copyClassName="h-11"
                />
              </>
            )}
          </section>
        )}

        {/* History page */}
        {view === "history" && (
        <section aria-label="解析历史" className="pt-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-label="返回解析"
              onClick={() => setView("home")}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] active:bg-[var(--surface-2)]"
            >
              <IconChevron dir="left" className="h-5 w-5" />
            </button>
            <div className="min-w-0 flex-1">
              <h2 className="text-xl font-bold">解析历史</h2>
              {history.isPending ? (
                <span className="skeleton-block mt-1.5 block h-3 w-44 rounded-full" aria-hidden="true" />
              ) : history.isError ? (
                <p className="mt-0.5 text-xs font-medium text-[#ff6b8a]">加载失败 · 点击下方按钮重试</p>
              ) : (
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  共 {records.length} 条 · 最多保存 100 条，超出后自动删最旧的
                </p>
              )}
            </div>
            {records.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  clearHistory.reset();
                  setConfirmClear(true);
                }}
                className="h-9 shrink-0 rounded-full px-3 text-sm text-[var(--dim)] active:bg-[var(--surface)]"
              >
                清空全部
              </button>
            )}
          </div>

          {history.isPending && <HistoryLoading />}
          {history.isError && (
            <HistoryError
              onRetry={() => void history.refetch()}
              isRetrying={history.isFetching}
              onBack={() => setView("home")}
            />
          )}
          {!history.isPending && !history.isError && records.length === 0 && (
            <div className="mt-4 rounded-3xl bg-[var(--surface)] px-4 py-8 text-center">
              <p className="text-sm text-[var(--dim)]">
                还没有解析过，粘贴一个抖音链接试试，视频和图文都可以
              </p>
              <button
                type="button"
                onClick={() => setView("home")}
                className="btn-duotone mt-4 inline-flex h-10 items-center rounded-full bg-[var(--accent)] px-5 text-sm font-bold text-black"
              >
                去解析
              </button>
            </div>
          )}

          <ul className="mt-3 space-y-2">
            {records.map((r) => (
              <li key={r.id} className="rounded-3xl bg-[var(--surface)] p-3">
                <button
                  type="button"
                  aria-label={`查看：${r.title}`}
                  onClick={() => openFromHistory(r)}
                  className="flex w-full items-center gap-3 text-left"
                >
                  <StoredThumb
                    recordId={r.id}
                    kind="cover"
                    src={r.coverUrl}
                    alt=""
                    className="h-16 w-12 shrink-0 rounded-xl object-cover"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 text-sm font-medium leading-snug">{r.title}</span>
                    <span className="mt-0.5 block truncate text-xs text-[var(--dim)]">
                      @{r.authorName} · {fmtDate(r.createdAt)}
                      {r.kind === "images"
                        ? r.images.length > 0
                          ? ` · 图文 ${r.images.length} 图${r.clips.length > 0 ? ` ${r.clips.length} 视频` : ""}`
                          : " · 图文"
                        : r.sizeStr
                          ? ` · ${r.sizeStr}`
                          : ""}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1 text-[11px] text-[var(--dim)]">
                      <IconLink className="h-3 w-3 shrink-0" />
                      <span className="truncate">{r.sourceUrl}</span>
                    </span>
                  </span>
                </button>
                {fileError?.id === r.id && (
                  <p role="alert" className="mt-2 text-xs text-[#ff6b8a]">{fileError.msg}</p>
                )}
                <div className="mt-3 flex items-center gap-2 border-t border-[var(--border)] pt-3">
                  {r.kind === "video" ? (
                    <button
                      type="button"
                      aria-label={`下载：${r.title}`}
                      onClick={() => void downloadVideo(r)}
                      disabled={downloadingId === r.id}
                      className="relative inline-flex h-10 flex-1 items-center justify-center gap-1.5 overflow-hidden rounded-full bg-[var(--accent)] text-sm font-bold text-black disabled:opacity-50"
                    >
                      {downloadingId === r.id && (
                        <ButtonProgressFill progress={historyDlProgress(r)} />
                      )}
                      <span className="relative inline-flex items-center gap-1.5">
                        <IconDownload className="h-4 w-4" /> {downloadingId === r.id ? dlLabel(historyDlProgress(r)) : preparedMap[`video-${r.id}`] ? "保存" : "下载视频"}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={`查看图文：${r.title}`}
                      onClick={() => openFromHistory(r)}
                      className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] text-sm font-bold text-black"
                    >
                      查看图文
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`复制原链接：${r.title}`}
                    onClick={() => void copyText(`hist-link-${r.id}`, r.sourceUrl)}
                    className="inline-flex h-10 w-28 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3.5 text-xs font-medium active:bg-[var(--surface-2)]"
                  >
                    <IconCopy className="h-4 w-4 shrink-0" /> {copiedKey === `hist-link-${r.id}` ? "已复制" : "复制链接"}
                  </button>
                  <button
                    type="button"
                    aria-label={`删除：${r.title}`}
                    onClick={() => deleteRecord.mutate(r.id)}
                    disabled={deleteRecord.isPending}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[var(--dim)] active:bg-[var(--surface-2)] disabled:opacity-50"
                  >
                    <IconTrash className="h-4 w-4" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
        )}

        {confirmClear && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4"
            onClick={() => {
              if (!clearHistory.isPending) setConfirmClear(false);
            }}
          >
            <div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="clear-dialog-title"
              aria-describedby="clear-dialog-desc"
              className="clear-dialog-card w-full max-w-sm rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 id="clear-dialog-title" className="text-lg font-bold">清空全部记录？</h3>
              <p id="clear-dialog-desc" className="mt-2 text-sm text-[var(--dim)]">
                将删除全部 {records.length} 条解析记录，删除后无法恢复
              </p>
              {clearHistory.isError && (
                <p role="alert" className="mt-3 rounded-2xl bg-[rgba(254,44,85,0.12)] px-3 py-2.5 text-sm text-[#ff6b8a]">
                  {clearHistory.error instanceof Error ? clearHistory.error.message : "清空失败，请重试"}
                </p>
              )}
              <div className="mt-5 flex gap-2">
                <button
                  ref={clearCancelRef}
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  disabled={clearHistory.isPending}
                  className="h-10 flex-1 rounded-full border border-[var(--border)] px-4 text-sm font-medium active:bg-[var(--surface-2)] disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => clearHistory.mutate()}
                  disabled={clearHistory.isPending}
                  className="h-10 flex-1 rounded-full bg-[var(--accent-red)] px-4 text-sm font-semibold text-white disabled:opacity-50"
                >
                  {clearHistory.isPending ? "清空中…" : "清空"}
                </button>
              </div>
            </div>
          </div>
        )}

        {view === "home" && (
          <footer className="mt-10 text-center text-xs leading-relaxed text-[var(--dim)]">
            <p>请只下载你有权保存的内容，尊重原作者版权。</p>
            <p className="mt-1">视频若已被作者删除或设为私密，解析会失败。</p>
          </footer>
        )}
      </main>
    </div>
  );
}
