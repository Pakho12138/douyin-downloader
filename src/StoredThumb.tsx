import { useEffect, useState } from "react";
import {
  defaultThumbSrc,
  getThumb,
  thumbKey,
  type ThumbKind,
} from "./thumbs";

/**
 * Cover / avatar image with IndexedDB + default-placeholder fallback.
 *
 * Display order:
 *  1. The blob stored in IndexedDB for this record (survives the
 *     signed CDN URL expiring — this is the normal history case).
 *  2. The live `src` URL from the record (fresh parses, or while /
 *     if no blob was stored).
 *  3. A default placeholder image — when the stored blob is missing,
 *     the live URL has expired, or either fails to load. Never a
 *     broken-image icon, never an empty box.
 */
export function StoredThumb({
  recordId,
  kind,
  src,
  alt,
  className,
}: {
  recordId: number;
  kind: ThumbKind;
  src: string | null;
  alt: string;
  className?: string;
}) {
  const fallback = defaultThumbSrc(kind);
  const [displaySrc, setDisplaySrc] = useState<string>(src ?? fallback);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setDisplaySrc(src ?? fallback);
    void getThumb(thumbKey(kind, recordId)).then((blob) => {
      if (cancelled || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setDisplaySrc(objectUrl);
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [recordId, kind, src, fallback]);

  return (
    <img
      src={displaySrc}
      alt={alt}
      className={className}
      onError={() => {
        // Stored blob or live URL failed — swap in the default image
        // once (guard against looping if the placeholder itself errs).
        setDisplaySrc((current) =>
          current === fallback ? current : fallback,
        );
      }}
    />
  );
}
