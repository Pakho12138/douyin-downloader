// Cover / avatar thumbnails in IndexedDB.
//
// History text records live in localStorage, but cover and avatar
// images do NOT go there (100 records of images would blow the ~5MB
// localStorage quota). Instead the small cover/avatar blobs are kept
// here, keyed by `${kind}:${recordId}`. The signed CDN URLs in the
// text record expire, so a stored blob is what keeps a history row's
// cover/avatar visible later; when a blob is missing or fails to
// render, the UI falls back to a default placeholder image (see
// StoredThumb) instead of a broken-image icon.
//
// Only covers and avatars are stored — never post images, clips or
// videos (those are re-fetched by re-parsing from the source link).

const DB_NAME = "douyin-downloader";
const DB_VERSION = 1;
const STORE = "thumbs";

export type ThumbKind = "cover" | "avatar";

export function thumbKey(kind: ThumbKind, recordId: number): string {
  return `${kind}:${recordId}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function idbAvailable(): boolean {
  try {
    return typeof indexedDB !== "undefined";
  } catch {
    return false;
  }
}

export async function getThumb(key: string): Promise<Blob | null> {
  if (!idbAvailable()) return null;
  try {
    const result = await withStore<Blob | undefined>("readonly", (s) =>
      s.get(key),
    );
    return result instanceof Blob ? result : null;
  } catch {
    return null;
  }
}

export async function putThumb(key: string, blob: Blob): Promise<void> {
  if (!idbAvailable()) return;
  try {
    await withStore("readwrite", (s) => s.put(blob, key));
  } catch {
    // Storage full/blocked — history still works, the row just falls
    // back to the live URL / default placeholder.
  }
}

export async function deleteThumb(key: string): Promise<void> {
  if (!idbAvailable()) return;
  try {
    await withStore("readwrite", (s) => s.delete(key));
  } catch {
    // best effort
  }
}

export async function deleteThumbsForRecord(recordId: number): Promise<void> {
  await Promise.all([
    deleteThumb(thumbKey("cover", recordId)),
    deleteThumb(thumbKey("avatar", recordId)),
  ]);
}

export async function clearThumbs(): Promise<void> {
  if (!idbAvailable()) return;
  try {
    await withStore("readwrite", (s) => s.clear());
  } catch {
    // best effort
  }
}

/** Drop stored thumbs whose record is no longer in history. */
export async function pruneThumbs(keepRecordIds: Set<number>): Promise<void> {
  if (!idbAvailable()) return;
  try {
    const db = await openDb();
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        const req = store.getAllKeys();
        req.onsuccess = () => {
          for (const key of req.result) {
            const id = Number(String(key).split(":")[1]);
            if (!keepRecordIds.has(id)) store.delete(key);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  } catch {
    // best effort
  }
}

/**
 * Fetch a cover/avatar URL (a same-origin /api/image proxy URL) and
 * store the blob. Failures are silent: the live URL or the default
 * placeholder covers the UI.
 */
export async function cacheThumbFromUrl(
  kind: ThumbKind,
  recordId: number,
  url: string | null,
): Promise<void> {
  if (!url) {
    await deleteThumb(thumbKey(kind, recordId));
    return;
  }
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const blob = await res.blob();
    if (blob.size === 0 || !blob.type.startsWith("image/")) return;
    await putThumb(thumbKey(kind, recordId), blob);
  } catch {
    // offline / expired — keep any previously stored blob
  }
}

/** Cache both thumbnails for a record; never throws. */
export async function cacheRecordThumbs(record: {
  id: number;
  coverUrl: string | null;
  authorAvatarUrl: string | null;
}): Promise<void> {
  await Promise.allSettled([
    cacheThumbFromUrl("cover", record.id, record.coverUrl),
    cacheThumbFromUrl("avatar", record.id, record.authorAvatarUrl),
  ]);
}

/* ---------- default placeholder images (no broken-image icons) ---------- */

function placeholderSvg(label: string, glyph: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320" viewBox="0 0 240 320">` +
    `<rect width="240" height="320" fill="#1e1e28"/>` +
    `<text x="120" y="150" font-size="72" text-anchor="middle" fill="#9a9aa5">${glyph}</text>` +
    `<text x="120" y="200" font-size="22" text-anchor="middle" fill="#9a9aa5" font-family="sans-serif">${label}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function avatarPlaceholderSvg(): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">` +
    `<rect width="96" height="96" fill="#1e1e28"/>` +
    `<circle cx="48" cy="36" r="16" fill="#9a9aa5"/>` +
    `<path d="M16 88c4-20 16-28 32-28s28 8 32 28z" fill="#9a9aa5"/>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export const DEFAULT_COVER_SRC = placeholderSvg("暂无封面", "▦");
export const DEFAULT_AVATAR_SRC = avatarPlaceholderSvg();

export function defaultThumbSrc(kind: ThumbKind): string {
  return kind === "avatar" ? DEFAULT_AVATAR_SRC : DEFAULT_COVER_SRC;
}
